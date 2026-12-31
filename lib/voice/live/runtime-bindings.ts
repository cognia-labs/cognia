/**
 * Assembles what a live-voice session needs from the rest of the app: the
 * tools, their executor, the permission policy, and the conversation seed.
 *
 * This exists as its own module so the dialog stays a view. Everything here is
 * resolved **once**, at session start:
 *
 * - Re-resolving tools mid-session is a protocol-level session change most
 *   providers handle badly, and the model has already been told what exists.
 *   A tool that is no longer allowed is refused when it is called.
 * - Re-reading permissions mid-session would let a settings edit change the
 *   rules under a call the user is already looking at.
 */

import type { Experimental_RealtimeModelV4ToolDefinition as RealtimeToolDefinition } from "@ai-sdk/provider"
import type { AppSettings, ChatSession } from "@cognia/agent-config-types"
import type { UIMessage } from "ai"
import {
  mergePersonalMarks,
  type PersonalMarkV1,
} from "@cognia/plugin-contract/types/execution/acting-identity"
import { prepareOwnerHistory } from "@/lib/execution/personal-visibility"

import type { RealtimeToolPolicy } from "./approval"
import { buildLiveVoiceContextResult, type LiveVoiceContextLimits } from "./context"
import {
  VOICE_DELEGATION_STATUS_TOOL,
  VOICE_DELEGATION_STATUS_TOOL_NAME,
  VOICE_DELEGATION_TOOL,
  VOICE_DELEGATION_TOOL_NAME,
  type LiveVoiceDelegationRecord,
} from "./delegation"
import { mapRealtimeTools, type DroppedTool, type PluginToolEntry } from "./tools"
import type { RealtimeToolExecutionRequest, RealtimeToolExecutionResult } from "./tool-runtime"

type PermissionMode = NonNullable<AppSettings["permissionMode"]>

export interface LiveVoiceRuntimeDeps {
  listMessages(sessionId: string): Promise<UIMessage[]>
  /** The tools the model may use by itself in this conversation. */
  listReadTools(sessionId: string): Promise<PluginToolEntry[]>
  runReadTool(request: RealtimeToolExecutionRequest): Promise<RealtimeToolExecutionResult>
  getSession(
    sessionId: string
  ): Promise<Pick<ChatSession, "permissionMode" | "workingDir"> | undefined>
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

/** Lazy defaults — none of these are reachable from a node-env test. */
const defaultDeps: LiveVoiceRuntimeDeps = {
  listMessages: async (sessionId) => {
    const { listMessages } = await import("@/lib/db/messages")
    return listMessages(sessionId)
  },
  listReadTools: async (sessionId) => {
    const { listLiveVoiceReadTools } = await import("./read-tools")
    return listLiveVoiceReadTools(sessionId)
  },
  runReadTool: async (request) => {
    const { runLiveVoiceReadTool } = await import("./read-tools")
    return runLiveVoiceReadTool(request)
  },
  getSession: async (sessionId) => {
    const { getSession } = await import("@/lib/db/sessions")
    return getSession(sessionId)
  },
}

async function delegate(
  onDelegate: NonNullable<BuildLiveVoiceRuntimeOptions["onDelegate"]>,
  { args, callId, signal }: RealtimeToolExecutionRequest
): Promise<RealtimeToolExecutionResult> {
  const task = typeof args.task === "string" ? args.task.trim() : ""
  if (!task) return { error: "delegate_to_assistant requires a non-empty task description" }
  const record = await onDelegate({ task, callId, signal })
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
}

async function checkDelegations(
  onCheckDelegations: NonNullable<BuildLiveVoiceRuntimeOptions["onCheckDelegations"]>,
  { args }: RealtimeToolExecutionRequest
): Promise<RealtimeToolExecutionResult> {
  const runId = (typeof args.runId === "string" && args.runId.trim()) || undefined
  const records = await onCheckDelegations({ runId })
  return {
    result: {
      delegations: records
        .filter((item) => !runId || item.runId.endsWith(runId))
        .map(({ runId: id, status, summary, pendingApprovals, latestDetail }) => ({
          runId: id,
          status,
          summary,
          ...(pendingApprovals ? { pendingApprovals } : {}),
          ...(latestDetail ? { latestDetail } : {}),
        })),
    },
  }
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
  const { sessionId, onDelegate, onCheckDelegations } = options
  if (options.supportsTools && sessionId) {
    let readTools: PluginToolEntry[] = []
    try {
      readTools = await deps.listReadTools(sessionId)
    } catch {
      // Plugin store unavailable — carry on without plugin tools, and say so.
      bindings.toolsUnavailable = true
    }
    // The call's own tools go first: they are always within the budget, and a
    // plugin tool of the same name is the duplicate.
    const { tools, dropped, toolMeta } = mapRealtimeTools([
      ...(onDelegate ? [VOICE_DELEGATION_TOOL] : []),
      ...(onCheckDelegations ? [VOICE_DELEGATION_STATUS_TOOL] : []),
      ...readTools,
    ])
    bindings.droppedTools = dropped

    if (tools.length > 0) {
      // Session lookup unavailable — continue with the explicit policy fields.
      const session = await deps.getSession(sessionId).catch(() => undefined)
      const permissionMode =
        options.policy.permissionMode ?? session?.permissionMode ?? options.defaultPermissionMode
      const cwd = options.policy.cwd ?? session?.workingDir
      const meta = Object.entries(toolMeta)

      bindings.tools = tools
      bindings.toolExecution = {
        sessionId,
        policy: {
          ...options.policy,
          ...(permissionMode ? { permissionMode } : {}),
          ...(cwd ? { cwd } : {}),
          toolAccess: Object.fromEntries(
            meta.flatMap(([name, { access }]) => (access ? [[name, access]] : []))
          ),
          toolPathParams: Object.fromEntries(
            meta.flatMap(([name, { pathParams }]) => (pathParams ? [[name, pathParams]] : []))
          ),
          requiresPerCallTools: new Set(
            meta.flatMap(([name, { requiresApproval }]) => (requiresApproval ? [name] : []))
          ),
        },
        allowedToolNames: new Set(tools.map((tool) => tool.name)),
        execute: async (request) => {
          try {
            if (onDelegate && request.name === VOICE_DELEGATION_TOOL_NAME) {
              return await delegate(onDelegate, request)
            }
            if (onCheckDelegations && request.name === VOICE_DELEGATION_STATUS_TOOL_NAME) {
              return await checkDelegations(onCheckDelegations, request)
            }
            return await deps.runReadTool(request)
          } catch (cause) {
            return { error: cause instanceof Error ? cause.message : String(cause) }
          }
        },
      }
    }
  }

  // ── Conversation seed ────────────────────────────────────────────────
  if (sessionId) {
    try {
      const history = await deps.listMessages(sessionId)
      const visible = await prepareOwnerHistory(
        history.map((message) => ({ ...message, sessionId }))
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
