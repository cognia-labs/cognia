/**
 * Assembles what a live-voice session needs from the rest of the app: the tool
 * manifest, the tool executor, the permission policy, and the conversation
 * seed.
 *
 * This exists as its own module so the dialog stays a view. Everything here is
 * resolved **once**, at session start:
 *
 * - Re-resolving tools mid-session is a protocol-level session change most
 *   providers handle badly, and the model has already been told what exists.
 * - Re-reading permissions mid-session would let a settings edit change the
 *   rules under a call the user is already looking at.
 *
 * Tools come from `buildPluginToolsManifest()` rather than `resolveSendOptions()`.
 * The manifest is exactly the `pluginTools` field `resolveSendOptions` would
 * return, minus the twin RAG and memory-recall passes that a voice session has
 * no use for and that the plan explicitly did not want re-run per session.
 */

import type { Experimental_RealtimeModelV4ToolDefinition as RealtimeToolDefinition } from "@ai-sdk/provider"
import type { AppSettings } from "@cognia/agent-config-types"

type PermissionMode = NonNullable<AppSettings["permissionMode"]>
import type { UIMessage } from "ai"
import {
  mergePersonalMarks,
  type PersonalMarkV1,
} from "@cognia/plugin-contract/types/execution/acting-identity"
import { prepareOwnerHistory } from "@/lib/execution/personal-visibility"

import type { RealtimeToolPolicy } from "./approval"
import { buildLiveVoiceContextResult, type LiveVoiceContextLimits } from "./context"
import {
  VOICE_DELEGATION_STATUS_TOOL_DEFINITION,
  VOICE_DELEGATION_STATUS_TOOL_NAME,
  VOICE_DELEGATION_TOOL_DEFINITION,
  VOICE_DELEGATION_TOOL_NAME,
  type LiveVoiceDelegationRecord,
} from "./delegation"
import { mapRealtimeTools, type DroppedTool, type PluginToolEntry } from "./tools"
import type { RealtimeToolExecutionRequest, RealtimeToolExecutionResult } from "./tool-runtime"
import { findDeclaredModuleTool, moduleToolNamesWhere } from "@/lib/modules/tool-declarations"

export interface LiveVoiceSessionMetadata {
  permissionMode?: PermissionMode | null
  workingDir?: string
}

export interface LiveVoiceRuntimeDeps {
  listMessages(sessionId: string): Promise<UIMessage[]>
  buildPluginToolsManifest(): Promise<PluginToolEntry[]>
  executeTool(request: RealtimeToolExecutionRequest): Promise<RealtimeToolExecutionResult>
  getSession?(sessionId: string): Promise<LiveVoiceSessionMetadata | undefined>
}

export interface BuildLiveVoiceRuntimeOptions {
  /** Chat session to seed from and to attribute approvals to. */
  sessionId?: string
  /**
   * Whether ANY candidate this start may connect to supports tools. The
   * manifest is resolved once for the whole start; each candidate is then
   * handed the tools only if it supports them itself, so a fallback from a
   * tool-less provider (Doubao) to one with tools (Qwen, Baidu) keeps them.
   */
  supportsTools: boolean
  policy: RealtimeToolPolicy
  /** App-level fallback permission mode when the session specifies none (AV10). */
  defaultPermissionMode?: PermissionMode | null
  limits: LiveVoiceContextLimits
  /**
   * Optional durable voice delegation handler (PG2). When provided on a
   * tool-capable session, advertises the built-in `delegate_to_assistant` tool
   * so the voice model can hand off complex tasks to the bound chat agent.
   */
  onDelegate?(request: {
    task: string
    callId: string
    signal?: AbortSignal
  }): Promise<LiveVoiceDelegationRecord>
  /**
   * Optional read-only delegation progress query handler (PG2). Advertises
   * `get_delegation_status` so the user can ask about delegated runs by voice.
   */
  onCheckDelegations?(request: { runId?: string }): Promise<LiveVoiceDelegationRecord[]>
  deps?: Partial<LiveVoiceRuntimeDeps>
}

export interface LiveVoiceRuntimeBindings {
  tools?: RealtimeToolDefinition[]
  toolExecution?: {
    sessionId: string
    policy: RealtimeToolPolicy
    /** Exact tool names advertised to the realtime provider (AV11). */
    allowedToolNames: ReadonlySet<string>
    execute(request: RealtimeToolExecutionRequest): Promise<RealtimeToolExecutionResult>
  }
  contextTranscript?: string
  /** Personal source marks inherited from seeded history messages. */
  inheritedPersonalMarks?: PersonalMarkV1[]
  /** True when the seeded history had to drop or clip turns to stay within budget. */
  contextTruncated?: boolean
  /** Tools the manifest offered that could not be advertised. */
  droppedTools: DroppedTool[]
  /** The chat history could not be read; the call starts without context. */
  historyUnavailable: boolean
  /** The tool manifest could not be built; the call starts without tools. */
  toolsUnavailable: boolean
}

// These names are routed around invokePluginTool by agent-tool-dispatch. Their
// host runners do not share one cancellation contract, so advertising them in
// a Gemini session would let toolCallCancellation report success while a
// dialog/task/terminal side effect kept running. Regular plugin tools receive
// AbortSignal through PluginToolContext and remain eligible.
const NON_CANCELLABLE_LIVE_VOICE_TOOLS = new Set([
  "ask_user",
  "web_search",
  "web_fetch",
  "list_sessions",
  "send_session_message",
  "Skill",
  "load_skill",
  "load_skill_resource",
  "dispatch_agent",
  "Task",
  // Module-contributed tools whose runner does not honour the signal.
  ...moduleToolNamesWhere((declaration) => declaration.cancellable === false),
])

function liveVoiceToolIsCancellable(entry: PluginToolEntry): boolean {
  return !NON_CANCELLABLE_LIVE_VOICE_TOOLS.has(entry.name)
}

/** Lazy defaults — none of these are reachable from a node-env test. */
const defaultDeps: LiveVoiceRuntimeDeps = {
  listMessages: async (sessionId) => {
    const { listMessages } = await import("@/lib/db/messages")
    return listMessages(sessionId)
  },
  buildPluginToolsManifest: async () => {
    const { buildPluginToolsManifest } = await import("@/lib/plugin/bridge/sidecar-tools-bridge")
    return buildPluginToolsManifest()
  },
  executeTool: async (request) => {
    const { handlePluginToolExec } = await import("@/lib/plugin/bridge/agent-tool-dispatch")
    const response = await handlePluginToolExec({
      type: "plugin_tool_exec",
      sessionId: request.sessionId,
      toolUseId: request.callId,
      name: request.name,
      args: request.args,
      abortSignal: request.signal,
    })
    return { result: response.result, error: response.error }
  },
  getSession: async (sessionId) => {
    const { getSession } = await import("@/lib/db/sessions")
    return getSession(sessionId)
  },
}

/**
 * Resolve everything the controller needs beyond the socket itself.
 *
 * Failures are absorbed: a session that cannot read its history or its plugin
 * manifest is still a usable voice session, just without context or tools.
 * Refusing to start would be a worse trade — but the degradation is reported
 * (`historyUnavailable`, `toolsUnavailable`, `droppedTools`) so the dialog can
 * tell the user what the model does not have.
 */
export async function buildLiveVoiceRuntimeBindings(
  options: BuildLiveVoiceRuntimeOptions
): Promise<LiveVoiceRuntimeBindings> {
  const deps = { ...defaultDeps, ...options.deps }
  const bindings: LiveVoiceRuntimeBindings = {
    droppedTools: [],
    historyUnavailable: false,
    toolsUnavailable: false,
  }

  // ── Tools ────────────────────────────────────────────────────────────
  // A provider whose tool support is dormant gets none, and without a chat
  // session there is nowhere to attribute an approval card to.
  if (options.supportsTools && options.sessionId) {
    let mappedTools: RealtimeToolDefinition[] = []
    let mappedToolMeta: Record<
      string,
      { access?: string; pathParams?: readonly string[]; requiresApproval?: boolean }
    > = {}
    try {
      const manifest = await deps.buildPluginToolsManifest()
      const cancellable = manifest.filter(liveVoiceToolIsCancellable)
      const mapping = mapRealtimeTools(cancellable)
      bindings.droppedTools = mapping.dropped
      mappedTools = mapping.tools
      mappedToolMeta = mapping.toolMeta ?? {}
    } catch {
      // Plugin store unavailable — carry on without plugin tools, and say so.
      bindings.toolsUnavailable = true
    }

    const advertisedTools = [...mappedTools]
    if (
      options.onDelegate &&
      !advertisedTools.some((tool) => tool.name === VOICE_DELEGATION_TOOL_NAME)
    ) {
      advertisedTools.push(VOICE_DELEGATION_TOOL_DEFINITION)
    }
    if (
      options.onCheckDelegations &&
      !advertisedTools.some((tool) => tool.name === VOICE_DELEGATION_STATUS_TOOL_NAME)
    ) {
      advertisedTools.push(VOICE_DELEGATION_STATUS_TOOL_DEFINITION)
    }

    if (advertisedTools.length > 0) {
      let sessionMeta: LiveVoiceSessionMetadata | undefined
      const shouldReadSession =
        (options.policy.permissionMode == null || !options.policy.cwd) &&
        (options.deps?.getSession !== undefined || options.deps === undefined)
      if (shouldReadSession && deps.getSession) {
        try {
          sessionMeta = await deps.getSession(options.sessionId)
        } catch {
          // Session lookup unavailable — continue with explicit policy fields.
        }
      }

      const toolAccess: Record<string, string> = { ...(options.policy.toolAccess ?? {}) }
      const toolPathParams: Record<string, readonly string[]> = {
        ...(options.policy.toolPathParams ?? {}),
      }
      const requiresPerCallTools = new Set<string>(options.policy.requiresPerCallTools ?? [])
      let hasToolMeta = false

      if (options.onDelegate && !(VOICE_DELEGATION_TOOL_NAME in toolAccess)) {
        toolAccess[VOICE_DELEGATION_TOOL_NAME] = "write"
        hasToolMeta = true
      }
      if (options.onCheckDelegations && !(VOICE_DELEGATION_STATUS_TOOL_NAME in toolAccess)) {
        toolAccess[VOICE_DELEGATION_STATUS_TOOL_NAME] = "read"
        hasToolMeta = true
      }

      for (const tool of mappedTools) {
        const meta = mappedToolMeta[tool.name]
        const declared = findDeclaredModuleTool(tool.name)?.declaration
        const access = meta?.access ?? declared?.effect
        if (access && !(tool.name in toolAccess)) {
          toolAccess[tool.name] = access
          hasToolMeta = true
        }
        if (meta?.pathParams?.length && !(tool.name in toolPathParams)) {
          toolPathParams[tool.name] = meta.pathParams
          hasToolMeta = true
        }
        if (
          (meta?.requiresApproval === true || declared?.consent === "per-call") &&
          !requiresPerCallTools.has(tool.name)
        ) {
          requiresPerCallTools.add(tool.name)
          hasToolMeta = true
        }
      }

      const resolvedPermissionMode =
        options.policy.permissionMode ??
        sessionMeta?.permissionMode ??
        options.defaultPermissionMode
      const resolvedCwd = options.policy.cwd ?? sessionMeta?.workingDir
      const needsPolicyEnrichment =
        hasToolMeta ||
        (resolvedPermissionMode != null &&
          resolvedPermissionMode !== options.policy.permissionMode) ||
        (resolvedCwd !== undefined && resolvedCwd !== options.policy.cwd)

      const resolvedPolicy: RealtimeToolPolicy = needsPolicyEnrichment
        ? {
            ...options.policy,
            ...(resolvedPermissionMode != null ? { permissionMode: resolvedPermissionMode } : {}),
            ...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
            ...(Object.keys(toolAccess).length > 0 ? { toolAccess } : {}),
            ...(Object.keys(toolPathParams).length > 0 ? { toolPathParams } : {}),
            ...(requiresPerCallTools.size > 0 ? { requiresPerCallTools } : {}),
          }
        : options.policy

      const onDelegate = options.onDelegate
      const onCheckDelegations = options.onCheckDelegations
      const execute =
        onDelegate || onCheckDelegations
          ? async (request: RealtimeToolExecutionRequest): Promise<RealtimeToolExecutionResult> => {
              if (onDelegate && request.name === VOICE_DELEGATION_TOOL_NAME) {
                const task = typeof request.args.task === "string" ? request.args.task.trim() : ""
                if (!task) {
                  return { error: "delegate_to_assistant requires a non-empty task description" }
                }
                try {
                  const record = await onDelegate({
                    task,
                    callId: request.callId,
                    signal: request.signal,
                  })
                  return {
                    result: {
                      runId: record.runId,
                      sessionId: record.sessionId,
                      status: record.status,
                      created: record.created,
                      deduplicated: !record.created,
                      dispatchedToChat: record.dispatchedToChat,
                    },
                  }
                } catch (cause) {
                  return {
                    error: cause instanceof Error ? cause.message : String(cause),
                  }
                }
              }
              if (onCheckDelegations && request.name === VOICE_DELEGATION_STATUS_TOOL_NAME) {
                const runId =
                  typeof request.args.runId === "string" && request.args.runId.trim()
                    ? request.args.runId.trim()
                    : undefined
                try {
                  const records = await onCheckDelegations({ runId })
                  const filtered = runId
                    ? records.filter((item) => item.runId === runId || item.runId.endsWith(runId))
                    : records
                  return {
                    result: {
                      delegations: filtered.map((item) => ({
                        runId: item.runId,
                        status: item.status,
                        summary: item.summary,
                        ...(item.pendingApprovals
                          ? { pendingApprovals: item.pendingApprovals }
                          : {}),
                        ...(item.latestDetail ? { latestDetail: item.latestDetail } : {}),
                      })),
                    },
                  }
                } catch (cause) {
                  return {
                    error: cause instanceof Error ? cause.message : String(cause),
                  }
                }
              }
              return deps.executeTool(request)
            }
          : deps.executeTool

      bindings.tools = advertisedTools
      bindings.toolExecution = {
        sessionId: options.sessionId,
        policy: resolvedPolicy,
        allowedToolNames: new Set(advertisedTools.map((tool) => tool.name)),
        execute,
      }
    }
  }

  // ── Conversation seed ────────────────────────────────────────────────
  if (options.sessionId) {
    try {
      const history = await deps.listMessages(options.sessionId)
      const visible = await prepareOwnerHistory(
        history.map((message) => ({ ...message, sessionId: options.sessionId }))
      )
      const seeded = buildLiveVoiceContextResult(visible.messages, options.limits)
      if (seeded) {
        bindings.contextTranscript = seeded.transcript
        bindings.contextTruncated = seeded.truncated
        const marks = seeded.includedMessages.flatMap((message) => {
          const metadata = message.metadata as
            { personalMarks?: readonly PersonalMarkV1[] } | undefined
          return metadata?.personalMarks ?? []
        })
        if (marks.length > 0) {
          bindings.inheritedPersonalMarks = mergePersonalMarks(marks)
        }
      }
    } catch {
      // History unreadable — start cold rather than not at all, and say so.
      bindings.historyUnavailable = true
    }
  }

  return bindings
}
