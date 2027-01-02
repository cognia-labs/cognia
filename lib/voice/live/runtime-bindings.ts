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
import type { HandOverDecision, HandOverRequest } from "./hand-over"
import type { HandOverDecisionInput } from "./hand-over-decision"
import {
  CHECK_TASKS,
  runVoiceTaskTool,
  VOICE_TASK_TOOL_NAMES,
  VOICE_TASK_TOOLS,
  type VoiceTaskCall,
} from "./tasks"
import { mapRealtimeTools, type DroppedTool, type PluginToolEntry } from "./tools"
import {
  serializeToolOutput,
  type RealtimeToolExecutionRequest,
  type RealtimeToolExecutionResult,
} from "./tool-runtime"

type PermissionMode = NonNullable<AppSettings["permissionMode"]>

export interface LiveVoiceRuntimeDeps {
  runTaskTool: typeof runVoiceTaskTool
  listMessages(sessionId: string): Promise<UIMessage[]>
  /** The tools the model may use by itself in this conversation. */
  listReadTools(sessionId: string): Promise<PluginToolEntry[]>
  runReadTool(request: RealtimeToolExecutionRequest): Promise<RealtimeToolExecutionResult>
  /** Ask the model for background work what a hand-over is about. */
  decideHandOver(
    input: Omit<HandOverDecisionInput, "client">,
    sessionId: string | undefined
  ): Promise<HandOverDecision>
  getSession(
    sessionId: string
  ): Promise<Pick<ChatSession, "permissionMode" | "workingDir"> | undefined>
}

export interface BuildLiveVoiceRuntimeOptions {
  /** Chat session to seed from and to attribute approvals to. */
  sessionId?: string
  /**
   * Whether the tools are used with ANY candidate this start may connect to
   * (`usesCallTools`). The manifest is resolved once for the whole start; each
   * candidate is then handed the tools only if it has a use for them itself, so
   * a fallback from a tool-less provider (Doubao) to one with tools (Qwen)
   * keeps them.
   */
  usesTools: boolean
  policy: RealtimeToolPolicy
  /** App-level fallback permission mode when the session specifies none (AV10). */
  defaultPermissionMode?: PermissionMode | null
  limits: LiveVoiceContextLimits
  /** The call the model hands work over from. */
  taskCall: VoiceTaskCall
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
  /** For a voice model that hands over and does not say what. */
  decideHandOver?(request: HandOverRequest): Promise<HandOverDecision>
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
  runTaskTool: runVoiceTaskTool,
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
  decideHandOver: async (input, sessionId) => {
    const [{ decideHandOver }, { buildUtilityLlmClient }, { getSession }, { getSettings }] =
      await Promise.all([
        import("./hand-over-decision"),
        import("@/lib/ai/generation/utility-client"),
        import("@/lib/db/sessions"),
        import("@/lib/db/settings"),
      ])
    const client = buildUtilityLlmClient({
      session: sessionId ? await getSession(sessionId) : null,
      appSettings: await getSettings(),
      featureId: "live-voice-hand-over",
    })
    return decideHandOver({ ...input, client })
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
  // A provider whose tool support is dormant gets none. In a blank chat the
  // call can only hand work over, which gives it a conversation.
  const { sessionId, taskCall } = options
  if (options.usesTools) {
    let readTools: PluginToolEntry[] = []
    try {
      if (sessionId) readTools = await deps.listReadTools(sessionId)
    } catch {
      // Plugin store unavailable — carry on without plugin tools, and say so.
      bindings.toolsUnavailable = true
    }
    // The call's own tools go first: they are always within the budget, and a
    // plugin tool of the same name is the duplicate.
    const { tools, dropped, toolMeta } = mapRealtimeTools([...VOICE_TASK_TOOLS, ...readTools])
    bindings.droppedTools = dropped

    // Session lookup unavailable — continue with the explicit policy fields.
    const session = sessionId ? await deps.getSession(sessionId).catch(() => undefined) : undefined
    const permissionMode =
      options.policy.permissionMode ?? session?.permissionMode ?? options.defaultPermissionMode
    const cwd = options.policy.cwd ?? session?.workingDir
    const meta = Object.entries(toolMeta)

    const execute = async (request: RealtimeToolExecutionRequest) => {
      try {
        return await (VOICE_TASK_TOOL_NAMES.has(request.name)
          ? deps.runTaskTool(taskCall, request)
          : deps.runReadTool(request))
      } catch (cause) {
        return { error: cause instanceof Error ? cause.message : String(cause) }
      }
    }

    bindings.tools = tools
    bindings.toolExecution = {
      // Only a read tool ever asks, and a blank chat has none.
      sessionId: sessionId ?? taskCall.callId,
      policy: {
        ...options.policy,
        taskTools: VOICE_TASK_TOOL_NAMES,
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
      execute,
    }
    bindings.decideHandOver = async (request) => {
      const chatId = taskCall.chatId() ?? sessionId
      const tasks = await execute({
        sessionId: chatId ?? taskCall.callId,
        callId: "hand-over",
        name: CHECK_TASKS,
        args: {},
        signal: new AbortController().signal,
      })
      return deps.decideHandOver({ request, tools, tasks: serializeToolOutput(tasks) }, chatId)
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
