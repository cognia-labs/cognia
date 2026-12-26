/**
 * The ONE Cognia context resolver shared by every TUI backend.
 *
 * Before this module existed, `session-runner.ts` (built-in sidecar) resolved a
 * session's full meaning — project instructions, output style, agent mode,
 * skills, tool policy, plugin/host tool manifests, attachments, twin grounding —
 * while `external-agent-session.ts` independently forwarded a five-field subset
 * of `ResolvedConfig`. Selecting Claude Code or Codex therefore silently changed
 * what the session *meant*, not just how it was transported.
 *
 * So the semantics live here, once, and each backend only translates the result:
 *   - the built-in mapper feeds sidecar `SendOptions`;
 *   - the external mapper feeds ACP/Codex `session/new` + prompt content.
 *
 * Nothing here builds a second prompt stack: `toBuildContext` →
 * `resolveSendOptions` remains the source of truth, and this module is the seam
 * that makes its result reachable from both transports (plus the per-turn work
 * — attachments, twin recall, subagent dispatch context — that used to be
 * trapped inside the built-in runner).
 */

import {
  resolveSendOptions as defaultResolveSendOptions,
  type BuildOptionsContext,
} from "@/lib/claude/build-options"
import type { SendContent, SendOptions, SessionKind, McpServer } from "@cognia/agent-config-types"
import type { ResolvedAgentExecutionSpec } from "@cognia/agent-config-types/agent-execution"
import type { AgentCompositionSelectionV1 } from "@cognia/agent-config-types/agent-composition"
import type { AgentCapabilityGrantV1 } from "@cognia/agent-config-types/agent-capability-grant"
import { createLogger } from "@cognia/logging"

import { buildAttachmentContent, type BuiltAttachmentContent } from "./attachments/build"
import { type ResolvedConfig } from "../config/schema"
import { toBuildContext } from "../config/to-build-context"
import { loadMcpServers } from "../mcp/load-mcp-config"
import { applyDisabled, readDisabled, readDisabledTools } from "../mcp/mcp-state"
import { readEnabled } from "../skill/skill-state"
import { CliDbSnapshotError, ensureCliDb, getOpenCliDbMode } from "../db/bootstrap"
import { primeCliPromptOverrides, type PrimedCliPromptOverrides } from "./prompt-overrides"
import { ensurePluginRuntime } from "../plugin/plugin-runtime"
import { resolveDevPluginsDir } from "../plugin/dev-plugins"
import { fetchTwinContext as defaultFetchTwinContext } from "../twin/context-client"
import { readToolApprovals } from "./tool-approvals"
import { withCliAutoApprovedTools, withCliDisabledMcpTools } from "./tool-suppression"
import {
  applySubagentModelOverrides,
  discoverDispatchableAgents,
  type AgentSummary,
} from "./discover-agents"
import { withBuiltinAgents } from "./builtin-agents"
import { loadAgentMode } from "../config/agent-mode"
import type { AgentModeConfig } from "@cognia/plugin-contract/types/agent/agent-mode"
import { buildCliSubagentToolManifest } from "./subagent-dispatch"
import {
  DISPATCH_AGENT_TOOL_NAME,
  TASK_TOOL_NAME,
} from "@/lib/ai/agent/execution/delegation/dispatch-agent-tool"
import {
  buildLoadSkillManifestEntries,
  LOAD_SKILL_RESOURCE_TOOL_NAME,
  releaseCliSkillLoadContext,
  type LoadableSkill,
} from "./skill-load-tool"
import { hashContextVersion } from "./context-version"
import {
  type CliHooks,
  hasAnyHookGroup,
  resolveCliHooksConfig,
} from "../hooks/resolve-hooks-config"
import { BUILT_IN_SKILL_CATALOG, builtinSkillId } from "@/lib/skills/built-in-catalog"
import { resolveSkillDelivery } from "@/lib/skills/delivery"
import { inferBuiltInSkillIntents } from "@/lib/skills/intent-resolver"

/** What the attachment builder did with this turn's `@<path>` references. */
export interface AttachmentSummary {
  /** Images encoded as native blocks. */
  imageCount: number
  /** PDFs sent as native document blocks. */
  documentCount: number
  /** Refs whose extracted text was folded into the prompt. */
  injectedFiles: string[]
  /** Refs that went through OCR (a subset of `injectedFiles`). */
  ocr: string[]
  /** Refs that could not be read/extracted. */
  failed: string[]
  /** `@refs` with an unknown/binary extension — left literal. */
  skipped: string[]
}

/**
 * The backend-neutral meaning of a session.
 *
 * `sendOptions` is the resolved desktop payload and stays the single carrier of
 * prompt/tool/policy truth; the sibling fields are the parts a non-sidecar
 * transport needs to read WITHOUT understanding `SendOptions` (an ACP
 * `session/new` has no field for "the resolved plugin manifest").
 */
export interface ResolvedCliSessionContext {
  sessionId: string
  cwd: string
  /** `/add-dir` roots, already deduped. */
  additionalDirectories: string[]
  /** The full desktop-resolved payload — prompt, tools, policy, MCP, model. */
  sendOptions: SendOptions & Pick<CliHooks, "allowedHttpHookUrls">
  /** The MCP rows the user enabled (`.mcp.json` minus the `/mcp` overlay). */
  mcpServers: McpServer[]
  /** Dispatchable subagents backing `dispatch_agent`. */
  agents: AgentSummary[]
  /** True when the `dispatch_agent` manifest entry was surfaced. */
  subagentToolEnabled: boolean
  /** Skill ids that resolved into the prompt (empty for plain chat). */
  activeSkillIds: string[]
  /** Actual shared-resolver delivery, including injected surface built-ins. */
  skillLoadScope?: Parameters<NonNullable<BuildOptionsContext["onResolvedSkillLoadScope"]>>[0]
  /** Capability-valid contextual built-ins available for per-turn discovery. */
  contextualSkills: Array<LoadableSkill & { intents: string[] }>
  /** Set when the CLI-local db refused to open with an unsafe snapshot. */
  databaseError: CliDbSnapshotError | null
  /**
   * Hash over every field an external protocol bakes into `session/new`.
   *
   * A change here means the external agent's conversational context no longer
   * matches what Cognia would send, so the protocol session must be recreated
   * rather than silently continued (see ADR-0090 / the external restart path).
   * The built-in backend re-resolves options instead, so it ignores this.
   */
  contextVersion: string
}

/** Everything one turn contributes on top of the session context. */
export interface ResolvedCliTurn {
  attachmentParts?: import("ai").UIMessage["parts"]
  /** Wire content for this turn (string, or multimodal blocks). */
  content: SendContent
  /** Attachment report, or null when the prompt referenced no `@<path>`. */
  attachments: AttachmentSummary | null
  /** Per-turn twin RAG recall, already redacted. Belongs to THIS message. */
  dynamicTwinContext?: string
  /** Contextual built-ins whose triggers matched this prompt. */
  contextualSkillIds?: string[]
  /**
   * Twin persona/identity, returned only on the first grounded turn.
   *
   * Session-stable in meaning but only obtainable once a message exists (the
   * twin bridge scores the message), so each backend places it itself: the
   * built-in path appends it to the cached system prompt, the external path —
   * whose `session/new` already happened — folds it into the turn content.
   */
  stableTwinContext?: string
  /** One-shot notice when twin grounding was requested but unreachable. */
  twinNotice?: string
}

export interface CliContextAssemblerParams {
  config: ResolvedConfig
  sessionId: string
  home: string
  sessionKind?: SessionKind
  allowUserInteraction?: boolean
  now?: () => number
  resolveOptions?: (ctx: BuildOptionsContext) => Promise<SendOptions>
  buildContent?: (
    prompt: string,
    cwd: string
  ) => BuiltAttachmentContent | Promise<BuiltAttachmentContent>
  resolveMcpServers?: () => McpServer[]
  resolveSkillIds?: () => string[]
  resolveLoadableSkills?: (ids: string[]) => Promise<LoadableSkill[]>
  resolveDisabledMcpTools?: () => Set<string>
  ensureDb?: () => Promise<unknown>
  resolveApprovedTools?: () => Set<string>
  loadPluginRuntime?: () => Promise<unknown>
  resolveAgents?: () => Promise<AgentSummary[]>
  resolveAgentMode?: () => Promise<AgentModeConfig | null>
  fetchTwin?: typeof defaultFetchTwinContext
  onResolvedExecutionSpec?: (spec: ResolvedAgentExecutionSpec) => void
  /** Definition-owned composition selection for SDK-created sessions. */
  compositionSelection?: AgentCompositionSelectionV1
  /**
   * Per-run capability grants (ADR-0198) for these turns: a dispatched
   * subagent's own tool limit, narrowed onto the allowlist its config gives.
   */
  capabilityGrants?: readonly AgentCapabilityGrantV1[]
  /**
   * The user's merged lifecycle-hook config, injected into `sendOptions.hooks`
   * so the sidecar registers them as SDK-native hooks. See
   * `cli/src/hooks/resolve-hooks-config.ts` for why the CLI has to do this
   * itself (the desktop's host-side injection is bypassed by the CLI transport).
   */
  resolveHooks?: () => SendOptions["hooks"]
  /**
   * Which agent these turns belong to, for the `agents` hook selector.
   * Defaults to whatever `resolveSendOptions` decides (`"chat"`); the subagent
   * runner passes `"subagent"`.
   */
  agentKind?: SendOptions["agentKind"]
  agentRef?: SendOptions["agentRef"]
  /** Load Prompt Center overrides before options resolve (see `primeCliPromptOverrides`). */
  primePromptOverrides?: (cwd: string) => Promise<PrimedCliPromptOverrides>
  /** The owning session's lifetime. A context still being built stops at its next step. */
  signal?: AbortSignal
}

export interface CliContextAssembler {
  /** Resolve (and cache) the session-stable context. */
  resolveSession(): Promise<ResolvedCliSessionContext>
  /** Resolve one turn against an already-resolved session context. */
  resolveTurn(
    prompt: string,
    session: ResolvedCliSessionContext,
    signal?: AbortSignal
  ): Promise<ResolvedCliTurn>
  /** Drop the cached session context so the next resolve re-reads everything. */
  invalidate(patch?: Partial<ResolvedConfig>): void
  /** The cached context, or null before the first resolve. Never resolves. */
  peek(): ResolvedCliSessionContext | null
  /** Re-read the user's MCP rows / approvals without a full re-resolve. */
  readonly config: ResolvedConfig
  readonly home: string
}

/**
 * Build the shared assembler. Every seam defaults to the same implementation
 * the built-in runner used, so extracting this changed no behavior.
 */
export function createCliContextAssembler(params: CliContextAssemblerParams): CliContextAssembler {
  const now = params.now ?? Date.now
  const { home, sessionId } = params
  let config = params.config
  const resolveOptions = params.resolveOptions ?? defaultResolveSendOptions
  const resolveMcpServers =
    params.resolveMcpServers ??
    (() => applyDisabled(loadMcpServers([config.cwd, home]), readDisabled(home)))
  const resolveSkillIds = params.resolveSkillIds ?? (() => [...readEnabled(home)])
  const resolveLoadableSkills =
    params.resolveLoadableSkills ??
    (async (ids: string[]): Promise<LoadableSkill[]> => {
      const { listEnabledSkillsByIds } = await import("@/lib/db/skills")
      const { findWorkspaceIdForPath } = await import("@/lib/db/projects")
      // The CLI runs in a directory, not in a UI selection. Resolving the
      // workspace from that directory is what keeps `cognia-agent --cwd
      // ~/other-repo` from inheriting whichever workspace the desktop app was
      // last looking at; when no workspace mounts the cwd, the shared default
      // (active, then Default) still applies.
      const projectId = await findWorkspaceIdForPath(config.cwd)
      const rows = await listEnabledSkillsByIds(ids, { projectId })
      return rows.map((s) => ({ id: s.id, name: s.name, description: s.description }))
    })
  const resolveDisabledMcpTools = params.resolveDisabledMcpTools ?? (() => readDisabledTools(home))
  const ensureDb = params.ensureDb ?? (() => ensureCliDb())
  const primePromptOverrides =
    params.primePromptOverrides ??
    ((cwd: string) => primeCliPromptOverrides(cwd, { home, ensureDb }))
  const resolveApprovedTools =
    params.resolveApprovedTools ?? (() => readToolApprovals(home, undefined, config.cwd))
  const resolveAgents =
    params.resolveAgents ??
    (async () =>
      applySubagentModelOverrides(
        withBuiltinAgents(await discoverDispatchableAgents([config.cwd, home])),
        config.subagentModels
      ))
  const resolveAgentMode =
    params.resolveAgentMode ??
    (async ({ agentMode, cwd }: ResolvedConfig) => {
      if (!agentMode) return null
      const { mode, diagnostics } = await loadAgentMode(agentMode, { cwd, home })
      for (const { message } of diagnostics) {
        createLogger("cli.agent-mode").warn(message, { modeId: mode.id })
      }
      return mode
    })
  const buildContentOverride = params.buildContent
  const fetchTwin = params.fetchTwin ?? defaultFetchTwinContext

  let cached: ResolvedCliSessionContext | null = null
  let inflight: Promise<ResolvedCliSessionContext> | null = null
  // The twin persona is emitted ONCE per resolved context; `invalidate` resets
  // it so a rebuilt prompt gets the persona back.
  let twinStableEmitted = false
  let twinNoticeShown = false

  async function build(config: ResolvedConfig): Promise<ResolvedCliSessionContext> {
    params.signal?.throwIfAborted()
    // Hydrate the in-tree plugin runtime BEFORE resolving options so
    // `buildPluginToolsManifest` (inside `resolveSendOptions`) sees the plugins.
    // A missing runtime would silently remove the sandbox's write tools.
    if (config.pluginTools || config.devPlugins || config.sandbox?.enabled) {
      const devPluginsDir = config.devPlugins
        ? (resolveDevPluginsDir(config.devPluginsDir, config.cwd) ?? undefined)
        : undefined
      const result = await (params.loadPluginRuntime
        ? params.loadPluginRuntime()
        : ensurePluginRuntime({
            devPluginsDir,
            scope: config.pluginTools || config.devPlugins ? "all" : "sandbox",
          }))
      if (result && typeof result === "object" && "ok" in result && result.ok === false) {
        const reason = "error" in result ? String(result.error) : "Unknown startup failure"
        throw Object.assign(
          new Error(
            `Plugin tool runtime failed to start: ${reason}. Repair the installation and retry the turn.`
          ),
          { code: "plugin_runtime_unavailable", retryable: true }
        )
      }
    }
    params.signal?.throwIfAborted()
    let ephemeralSkillIds = resolveSkillIds()
    let databaseError: CliDbSnapshotError | null = null
    let databaseReady = false
    // The desktop build-options pipeline reads enabled skills from Dexie via
    // `getDb()`, which throws unless the CLI-local db (and its `window` +
    // IndexedDB shims) is open. Open it before option resolution for explicitly
    // selected skills. Discovery and capture can open it later on demand.
    if (ephemeralSkillIds.length > 0) {
      try {
        await ensureDb()
        databaseReady = true
      } catch (err) {
        // Degrade gracefully: resolve options WITHOUT skills rather than let the
        // build-options Dexie read crash the whole turn. An unsafe snapshot is
        // different in kind — the user's data was moved aside, so degrading
        // silently would read as it having vanished.
        if (err instanceof CliDbSnapshotError) databaseError = err
        ephemeralSkillIds = []
      }
    }
    const agentMode = await resolveAgentMode(config).catch((error) => {
      if (config.agentMode) throw error
      return null
    })
    const mcpServers = resolveMcpServers()
    // Prompt Center overrides (ADR-0236). Skipped when the store was found
    // unsafe above: the user's data was moved aside and is reported once.
    const primedPrompts = databaseError === null ? await primePromptOverrides(config.cwd) : {}
    params.signal?.throwIfAborted()
    const ctx = toBuildContext({
      sessionId,
      config,
      mcpServers,
      ephemeralSkillIds,
      ...(primedPrompts.workspaceId ? { promptWorkspaceId: primedPrompts.workspaceId } : {}),
      ...(params.sessionKind ? { sessionKind: params.sessionKind } : {}),
      ...(agentMode ? { agentMode } : {}),
      // Live TUI turn: request token-level partials so the deltas keep feeding
      // the idle watchdog through a long single generation (large file write).
      interactive: params.allowUserInteraction !== false,
      now: now(),
    })
    if (params.agentKind === "subagent") ctx.isDispatchedSubagent = true
    ctx.onResolvedExecutionSpec = params.onResolvedExecutionSpec
    let skillLoadScope: ResolvedCliSessionContext["skillLoadScope"]
    ctx.onResolvedSkillLoadScope = (scope) => {
      skillLoadScope = scope
    }
    ctx.compositionSelection = params.compositionSelection
    if (params.capabilityGrants?.length) {
      ctx.capabilityGrants = [...(ctx.capabilityGrants ?? []), ...params.capabilityGrants]
    }
    const sendOptions: ResolvedCliSessionContext["sendOptions"] = withCliDisabledMcpTools(
      withCliAutoApprovedTools(await resolveOptions(ctx), resolveApprovedTools()),
      // Two overlays share this union: the `/mcp` panel's per-tool toggles and
      // the user's config `disabledTools` deny-list (any tool name).
      [...resolveDisabledMcpTools(), ...(config.disabledTools ?? [])]
    )
    params.signal?.throwIfAborted()
    const minimal = sendOptions.engineMode === "minimal"
    const skillLoadMode = minimal ? "name" : (config.skillLoadMode ?? "name")
    let contextualSkills: Array<LoadableSkill & { intents: string[] }> = []
    if (skillLoadMode === "name" && databaseError === null) {
      try {
        if (!databaseReady) {
          await ensureDb()
          databaseReady = true
        }
        const { listSkillsByIds } = await import("@/lib/db/skills")
        const rows = await listSkillsByIds(BUILT_IN_SKILL_CATALOG.map(builtinSkillId))
        const states = Object.fromEntries(rows.map((row) => [row.id, row.status ?? "enabled"]))
        const pluginTools = new Set((sendOptions.pluginTools ?? []).map((tool) => tool.name))
        const delivery = resolveSkillDelivery({
          intents: ["chart", "diagram", "extract-text-from-image", "research-web", "create-pet"],
          skillStates: states,
          capabilities: {
            artifactAuthoring: { available: pluginTools.has("artifact_create") },
            ocr: { available: pluginTools.has("ocr.extract") },
            webSearch: {
              available: pluginTools.has("web_search") || sendOptions.provider === "anthropic",
            },
            webFetch: {
              available: pluginTools.has("web_fetch") || sendOptions.provider === "anthropic",
            },
          },
        })
        contextualSkills = delivery.catalog.map(({ entry, storageId }) => ({
          id: storageId,
          name: entry.name,
          description: entry.description,
          intents: entry.triggers.intents,
        }))
      } catch (err) {
        if (err instanceof CliDbSnapshotError) databaseError = err
        contextualSkills = []
      }
    }
    // Hand the sidecar the real hook engine. The desktop gets this injected
    // host-side after its trust gate; the CLI transport bypasses that, so
    // without this line every CLI turn — TUI, subagent and headless alike —
    // runs with no SDK-native hooks at all.
    const resolvedHooks = params.resolveHooks
      ? { hooks: params.resolveHooks(), allowedHttpHookUrls: undefined }
      : resolveCliHooksConfig({ home, cwd: config.cwd })
    if (hasAnyHookGroup(resolvedHooks.hooks)) sendOptions.hooks = resolvedHooks.hooks
    if (resolvedHooks.allowedHttpHookUrls !== undefined) {
      sendOptions.allowedHttpHookUrls = resolvedHooks.allowedHttpHookUrls
    }
    if (params.agentKind) sendOptions.agentKind = params.agentKind
    if (params.agentRef) sendOptions.agentRef = params.agentRef
    // Surface the `dispatch_agent` (Task) tool so the model can launch a
    // subagent. The CLI's dispatch is ALWAYS its own: a model call round-trips
    // (`plugin_tool_exec` → the CLI handle → `runCliSubagent`) and runs over THIS
    // host's sidecar/provider — so the desktop agent map is dropped and the
    // provider-agnostic plugin tool becomes the single dispatch path.
    const agents = await resolveAgents().catch(() => withBuiltinAgents([]))
    delete sendOptions.agents
    // The AI SDK takes the first definition of each tool. A desktop schema
    // would shadow CLI-only agents and advertise targets the CLI cannot run.
    if (sendOptions.pluginTools) {
      sendOptions.pluginTools = sendOptions.pluginTools.filter(
        (tool) => tool.name !== DISPATCH_AGENT_TOOL_NAME && tool.name !== TASK_TOOL_NAME
      )
    }
    let subagentToolEnabled = false
    const manifest = buildCliSubagentToolManifest(agents)
    if (manifest) {
      sendOptions.pluginTools = [...(sendOptions.pluginTools ?? []), manifest]
      subagentToolEnabled = true
    }
    // Name-only skill loading (progressive disclosure): the prompt carries only
    // the catalog, so the model needs `load_skill` to pull a body on demand.
    const hasProgressiveCatalog =
      skillLoadMode === "name" && (ephemeralSkillIds.length > 0 || contextualSkills.length > 0)
    const resourceSkillIds = skillLoadScope?.allowedSkillIds ?? []
    if (hasProgressiveCatalog || resourceSkillIds.length > 0) {
      const explicitLoadable = hasProgressiveCatalog
        ? await resolveLoadableSkills(ephemeralSkillIds).catch((): LoadableSkill[] => [])
        : []
      const loadable = [...explicitLoadable, ...contextualSkills].filter(
        (skill, index, all) => all.findIndex((candidate) => candidate.id === skill.id) === index
      )
      const loaders = buildLoadSkillManifestEntries(loadable, resourceSkillIds).filter(
        (tool) => hasProgressiveCatalog || tool.name === LOAD_SKILL_RESOURCE_TOOL_NAME
      )
      const loaderNames = new Set(loaders.map((tool) => tool.name))
      sendOptions.pluginTools = [
        ...(sendOptions.pluginTools ?? []).filter((tool) => !loaderNames.has(tool.name)),
        ...loaders,
      ]
    } else {
      releaseCliSkillLoadContext(sessionId)
    }
    const additionalDirectories = [...new Set(config.additionalRoots ?? [])]
    return {
      sessionId,
      cwd: config.cwd,
      additionalDirectories,
      sendOptions,
      mcpServers,
      agents,
      subagentToolEnabled,
      activeSkillIds: ephemeralSkillIds,
      skillLoadScope,
      contextualSkills,
      databaseError,
      contextVersion: hashContextVersion({
        sendOptions,
        cwd: config.cwd,
        additionalDirectories,
        mcpServers,
      }),
    }
  }

  return {
    get config() {
      return config
    },
    home,
    peek() {
      return cached
    },
    invalidate(patch) {
      if (patch) config = { ...config, ...patch }
      releaseCliSkillLoadContext(sessionId)
      cached = null
      inflight = null
      twinStableEmitted = false
    },
    async resolveSession() {
      if (cached) return cached
      // Dedupe concurrent first turns: two sends racing the first resolve must
      // not each hydrate the plugin runtime and resolve options.
      if (!inflight) {
        const pending = build(config).then(
          (ctx) => {
            // A stale resolve must not replace options invalidated during startup.
            if (inflight === pending) {
              cached = ctx
              inflight = null
            }
            return ctx
          },
          (err) => {
            if (inflight === pending) inflight = null
            throw err
          }
        )
        inflight = pending
      }
      return inflight
    },
    async resolveTurn(prompt, session, signal) {
      const sendOptions = session.sendOptions
      let dynamicTwinContext: string | undefined
      let stableTwinContext: string | undefined
      let twinNotice: string | undefined
      // Digital-twin grounding (opt-in): REDACTED context from the running
      // desktop. Unreachable desktop → one notice, turn ungrounded.
      if (sendOptions.engineMode !== "minimal" && config.twin?.enabled && config.twin.characterId) {
        const twin = await fetchTwin(
          { characterId: config.twin.characterId, message: prompt, sessionId },
          { signal }
        )
        signal?.throwIfAborted()
        if (!twin) {
          if (!twinNoticeShown) {
            twinNoticeShown = true
            twinNotice =
              "Twin context unavailable — the Cognia desktop app is not reachable; continuing without it."
          }
        } else if (twin.applied) {
          const stable = twin.applied.stable ?? twin.applied.systemPrompt
          if (!twinStableEmitted && stable) {
            twinStableEmitted = true
            stableTwinContext = stable
          }
          dynamicTwinContext = twin.applied.dynamic
        }
      }
      // Assemble multimodal content: encode `@image` refs, inject text/rich-doc
      // content, and resolve `@*.pdf` per the active model (native block vs OCR).
      const activeProvider = sendOptions.provider ?? config.provider ?? "anthropic"
      let attachmentSessionReady = false
      const built = await (buildContentOverride
        ? buildContentOverride(prompt, config.cwd)
        : buildAttachmentContent(prompt, config.cwd, {
            persistSource: async (source) => {
              const { putSessionAsset } = await import("@/lib/db/session-assets")
              await ensureDb()
              if (getOpenCliDbMode() === "read-only") {
                // Readable for the rest of this process, but not on record as kept.
                await putSessionAsset({ sessionId, ...source, temporary: true })
                return
              }
              if (!attachmentSessionReady) {
                const { ensureSessionRow } = await import("./cli-session-store")
                await ensureSessionRow(sessionId, config, { ensureDb })
                attachmentSessionReady = true
              }
              await putSessionAsset({ sessionId, ...source })
            },
            provider: activeProvider,
            model: sendOptions.model ?? "",
            isAnthropic: activeProvider === "anthropic",
            anthropicKey: () =>
              config.providers["anthropic"]?.apiKey ?? process.env.ANTHROPIC_API_KEY ?? null,
            openaiKey: () =>
              config.providers["openai"]?.apiKey ?? process.env.OPENAI_API_KEY ?? null,
            geminiKey: () =>
              config.providers["google"]?.apiKey ??
              config.providers["gemini"]?.apiKey ??
              process.env.GOOGLE_GENERATIVE_AI_API_KEY ??
              process.env.GEMINI_API_KEY ??
              null,
            signal,
          }))
      const touched =
        built.imageCount > 0 ||
        built.documentCount > 0 ||
        built.injectedFiles.length > 0 ||
        built.ocr.length > 0 ||
        built.failed.length > 0 ||
        built.skipped.length > 0
      const inferredIntents = new Set(inferBuiltInSkillIntents(prompt))
      const contextual = session.contextualSkills.filter((skill) =>
        skill.intents.some((intent) => inferredIntents.has(intent))
      )
      const contextualSection = contextual.length
        ? [
            "<contextual-skills>",
            "Load and follow a listed Skill when it is relevant to this turn:",
            ...contextual.map(
              (skill) =>
                `- ${skill.id}: ${skill.name}${skill.description ? ` — ${skill.description}` : ""}`
            ),
            "</contextual-skills>",
          ].join("\n")
        : ""
      return {
        ...(built.attachmentParts ? { attachmentParts: built.attachmentParts } : {}),
        content: contextualSection
          ? prependTextBlock(built.content, contextualSection)
          : built.content,
        attachments: touched
          ? {
              imageCount: built.imageCount,
              documentCount: built.documentCount,
              injectedFiles: built.injectedFiles,
              ocr: built.ocr,
              failed: built.failed,
              skipped: built.skipped,
            }
          : null,
        ...(dynamicTwinContext ? { dynamicTwinContext } : {}),
        ...(contextual.length ? { contextualSkillIds: contextual.map((skill) => skill.id) } : {}),
        ...(stableTwinContext ? { stableTwinContext } : {}),
        ...(twinNotice ? { twinNotice } : {}),
      }
    },
  }
}

/** Wrap `text` in the `<twin-context>` envelope both backends send. */
export function twinContextBlock(text: string): string {
  return `<twin-context>\n${text}\n</twin-context>`
}

/** Prepend a text block to this turn's content, preserving multimodal shape. */
export function prependTextBlock(content: SendContent, block: string): SendContent {
  if (!block) return content
  return typeof content === "string"
    ? `${block}\n\n${content}`
    : [{ type: "text" as const, text: block }, ...content]
}
