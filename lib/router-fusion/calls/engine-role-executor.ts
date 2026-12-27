/**
 * Router + Fusion role calls on the official engines (ADR-0188 revision,
 * ADR-0268 R3).
 *
 * A role call whose deployment runs on an engine lane (`engine/engine-lane.ts`)
 * is one read-only turn of that engine in the run's working directory:
 *
 *   - **Claude Code**: one turn on an unpersisted session through the same
 *     resolver and capture a chat turn uses, so the thread's account channel
 *     (a subscription, a key, an Anthropic-protocol endpoint) carries it and
 *     no key has to sit in the renderer. Plan permission mode, the read-only
 *     tools Read, Grep, Glob, WebSearch and WebFetch, no MCP servers, and a
 *     responder that refuses anything else, so it can never edit or run.
 *   - **Codex**: one turn of the thread's Codex configuration in plan mode
 *     (read-only sandbox, no network, approvals never), never resuming the
 *     configuration's own conversation, refusing every permission request
 *     but reads.
 *
 * The role's system messages become the turn's system prompt and the rest its
 * prompt. A JSON answer is asked for with the same instruction the AI SDK lane
 * uses and, on Claude Code, with the SDK's structured output; the workflow
 * validates whatever comes back either way. An engine executes its own tools,
 * so it is never offered the run's request-only tools: its read-only tools
 * replace them, which is how a Panel member reads the code it is asked about.
 *
 * Usage is reported as the engine reported it (Anthropic-native buckets for
 * Claude Code, the agent's own figures for Codex); the ledger prices it by the
 * deployment's rate card — zero and estimated on a subscription. A failure is
 * classified by whether anything was sent, as the AI SDK lane does.
 */
import type { AppSettings, ChatSession } from "@cognia/agent-config-types"
import type {
  RawUsage,
  RoleCallErrorClass,
  RoleCallExecutor,
  RoleCallRequest,
  RoleCallResponse,
  UsageSemantics,
} from "@cognia/router-fusion"

import { getExecutionBroker } from "@/lib/execution/broker"
import type { RunAndCaptureResult } from "@/lib/ai/agent/execution/capture-types"
import type {
  AcpPermissionRequest,
  AcpPermissionResponse,
  ExternalAgentExecutionOptions,
  ExternalAgentResult,
} from "@cognia/plugin-contract/types/agent/external-agent"

import { engineOfDeployment, engineTurnPrompt } from "../engine/engine-lane"
import { jsonSystemInstruction } from "./role-call-executor"

/** How Anthropic reports usage: input excludes both cache tiers. */
export const ANTHROPIC_NATIVE_SEMANTICS: UsageSemantics = Object.freeze({
  inputIncludesCacheRead: false,
  inputIncludesCacheWrite: false,
  outputIncludesReasoning: true,
})

/** The tools a Claude Code role may use: reading the workspace and the web. */
export const CLAUDE_CODE_ROLE_TOOLS = ["Read", "Grep", "Glob", "WebSearch", "WebFetch"] as const

/** Turns a role may take to read before it answers. */
export const ENGINE_ROLE_MAX_TURNS = 16

/** A Codex role reads before it answers; bound it the way a commit-message run is. */
export const CODEX_ROLE_TIMEOUT_MS = 300_000

/** Tool kinds a Codex role may run: reads and searches, never an edit or a command. */
const CODEX_READ_KINDS = new Set(["read", "search", "think", "file_read", "fetch"])

/** Codex reports exclusive or inclusive prompt totals; the flag says which. */
function codexSemantics(includeCache: boolean | undefined): UsageSemantics {
  return {
    inputIncludesCacheRead: includeCache === true,
    inputIncludesCacheWrite: includeCache === true,
    outputIncludesReasoning: true,
  }
}

function count(value: unknown): number {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : 0
}

export interface ClaudeCodeRoleTurn {
  model: string
  systemPrompt: string
  prompt: string
  jsonSchema?: Record<string, unknown>
  cwd: string | null
  label: string
  /** The run whose caps and personal marks bound this turn. */
  executionRunId?: string
  /** The conversation whose turn waits for this role. */
  sessionId?: string
  signal: AbortSignal
}

export interface CodexRoleTurn {
  agentId: string
  model: string
  systemPrompt: string
  prompt: string
  cwd: string | null
  /** The run whose caps and personal marks bound this turn. */
  executionRunId?: string
  signal: AbortSignal
}

export interface EngineRoleExecutorDeps {
  appSettings: AppSettings
  /** The run's working directory, where every role reads: the thread's checkout. */
  workspaceRoot: string | null
  /**
   * The run's conversation works in a lightweight SSH workspace (ADR-0082
   * D1.2), or could not be read to tell. Its files are on another machine,
   * and an engine role reads with this desktop's file tools, so every engine
   * call is refused instead of reading the wrong computer.
   */
  remoteWorkspace?: boolean
  /** The Squad or workflow run that asked: every engine turn works within it. */
  parentExecutionRunId?: string
  /** The conversation whose messages the roles are given. */
  sessionId?: string
  /** Test seams; production runs the engines through the app's own paths. */
  runClaudeCode?: (turn: ClaudeCodeRoleTurn) => Promise<RunAndCaptureResult>
  runCodex?: (turn: CodexRoleTurn) => Promise<ExternalAgentResult | null>
}

/** Allow a read once, refuse everything else; never asks a person. */
export function decideCodexRolePermission(request: AcpPermissionRequest): AcpPermissionResponse {
  const requestId = request.requestId ?? request.id
  if (request.kind && CODEX_READ_KINDS.has(request.kind)) {
    const allow = request.options?.find((option) => option.kind === "allow_once")
    return {
      requestId,
      granted: true,
      scope: "once",
      ...(allow ? { optionId: allow.optionId } : {}),
    }
  }
  const reject = request.options?.find((option) => option.kind === "reject_once")
  return {
    requestId,
    granted: false,
    scope: "once",
    reason: "Router + Fusion roles are read-only",
    ...(reject ? { optionId: reject.optionId } : {}),
  }
}

/**
 * Claude Code's capture failure, in the ledger's classes. An abort is the
 * run's cancel; a provider status says whether the request was refused before
 * any work (429, 5xx) or rejected outright; a turn that never reached the
 * engine (`send_failed`) was not sent; anything else ended after the request
 * left, so its bill is unknowable.
 */
export function classifyClaudeCodeFailure(error: unknown): RoleCallErrorClass {
  const code = (error as { code?: unknown } | null)?.code
  const status = (error as { httpStatus?: unknown } | null)?.httpStatus
  if (code === "aborted") return "cancelled"
  if (code === "policy_refused") return "refusal"
  if (typeof status === "number") {
    if (status === 429 || status === 529) return "rate_limited"
    if (status === 401 || status === 403) return "auth"
    if (status >= 500) return "server_error"
    if (status >= 400) return "invalid_request"
  }
  if (code === "send_failed") return "not_sent"
  return "timeout_after_send"
}

/** Claude Code usage in the ledger's buckets (Anthropic-native: input excludes cache). */
export function claudeCodeRawUsage(usage: RunAndCaptureResult["usage"]): RawUsage {
  const cacheRead = count(usage?.cacheReadInputTokens)
  const cacheWrite = count(usage?.cacheCreationInputTokens)
  return {
    inputTokens: count(usage?.inputTokens),
    outputTokens: count(usage?.outputTokens),
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
  }
}

/** Codex usage in the ledger's buckets, and whether its prompt total includes the cache. */
export function codexRawUsage(result: ExternalAgentResult | null): {
  usage: RawUsage
  semantics: UsageSemantics
} {
  const tokens = result?.tokenUsage
  const cacheRead = count(tokens?.cacheReadTokens)
  const cacheWrite = count(tokens?.cacheWriteTokens)
  const reasoning = count(tokens?.reasoningTokens)
  return {
    usage: {
      inputTokens: count(tokens?.promptTokens),
      outputTokens: count(tokens?.completionTokens),
      ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
      ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
      ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
    },
    semantics: codexSemantics(tokens?.promptTokensIncludeCache),
  }
}

/** The answer a structured Claude Code turn produced: its parsed value, else its text. */
function claudeCodeAnswer(result: RunAndCaptureResult, json: boolean): string {
  if (json && result.structuredOutput !== undefined && result.structuredOutput !== null) {
    return JSON.stringify(result.structuredOutput)
  }
  return result.text
}

async function productionClaudeCodeTurn(
  appSettings: AppSettings,
  turn: ClaudeCodeRoleTurn
): Promise<RunAndCaptureResult> {
  const [{ resolveSendOptions }, { runAndCaptureAssistantReply }] = await Promise.all([
    import("@/lib/claude/build-options"),
    import("@/lib/ai/agent/execution/run-and-capture"),
  ])
  // A memory-only session id: nothing lands in anyone's history, and a hidden
  // read-only kind keeps the turn off a thread's engine mode and its prompt.
  const sessionId = `router-fusion-role:${globalThis.crypto.randomUUID()}`
  const {
    appendSystemPrompt: _appended,
    resumeSessionId: _resume,
    ...base
  } = await resolveSendOptions({
    session: {
      id: sessionId,
      kind: "subagent",
      model: turn.model,
      providerOverride: "anthropic",
    } as unknown as ChatSession,
    appSettings,
    engine: "claude-agent-sdk",
  })
  return runAndCaptureAssistantReply(
    sessionId,
    turn.prompt,
    {
      ...base,
      model: turn.model,
      systemPrompt: turn.systemPrompt,
      permissionMode: "plan",
      toolSurface: "default",
      allowedTools: [...CLAUDE_CODE_ROLE_TOOLS],
      mcpServers: {},
      maxTurns: ENGINE_ROLE_MAX_TURNS,
      ...(turn.cwd ? { cwd: turn.cwd } : {}),
      ...(turn.jsonSchema
        ? {
            claudeAgentSdk: {
              ...(base.claudeAgentSdk ?? { version: 1 as const }),
              outputFormat: { type: "json_schema" as const, schema: turn.jsonSchema },
            },
          }
        : {}),
    },
    {
      execution: {
        kind: "subagent",
        label: turn.label,
        ...(turn.sessionId ? { calledFrom: turn.sessionId } : {}),
      },
      ...(turn.executionRunId
        ? { outboundPolicy: { unattended: true, executionRunId: turn.executionRunId } }
        : {}),
      signal: turn.signal,
      // Plan mode already keeps it read-only; anything that still asks is refused.
      onPermissionRequest: (request) =>
        (CLAUDE_CODE_ROLE_TOOLS as readonly string[]).includes(request.toolName)
          ? { decision: "allow" }
          : { decision: "deny", message: "Router + Fusion roles are read-only" },
    }
  )
}

async function productionCodexTurn(turn: CodexRoleTurn): Promise<ExternalAgentResult | null> {
  const [{ executeOnExternalAgent }, { bindPersonalEgressOptions }] = await Promise.all([
    import("@/lib/ai/agent/external/manager"),
    import("@/lib/execution/personal-egress"),
  ])
  const options: ExternalAgentExecutionOptions & { agentId: string } = {
    agentId: turn.agentId,
    systemPrompt: turn.systemPrompt,
    permissionMode: "plan",
    // A role is its own task: the configuration's chat history must not steer it.
    resetExternalSession: true,
    timeout: CODEX_ROLE_TIMEOUT_MS,
    model: turn.model,
    signal: turn.signal,
    ...(turn.cwd ? { workingDirectory: turn.cwd } : {}),
    onPermissionRequest: async (request) => decideCodexRolePermission(request),
  }
  if (turn.executionRunId) {
    bindPersonalEgressOptions(options, { executionRunId: turn.executionRunId })
  }
  return executeOnExternalAgent(turn.prompt, options)
}

/**
 * An engine role has web tools and its own login, and its session is new: the
 * marks on the conversation or on the run that asked would not follow the
 * prompt there. Marked content, or marks that cannot be read, refuse the call.
 */
async function carriesPersonalContent(
  deps: Pick<EngineRoleExecutorDeps, "parentExecutionRunId" | "sessionId">
): Promise<boolean> {
  const sources = [
    ...(deps.parentExecutionRunId ? [{ executionRunId: deps.parentExecutionRunId }] : []),
    ...(deps.sessionId ? [{ sessionId: deps.sessionId, sessionDerived: true as const }] : []),
  ]
  if (!sources.length) return false
  const { personalEgressFenced } = await import("@/lib/execution/personal-egress")
  return personalEgressFenced({ personalSources: sources })
}

/**
 * The executor for engine-lane deployments. A deployment on no engine lane is
 * refused as an invalid request: the dispatching executor never sends one here.
 */
export function createEngineRoleExecutor(deps: EngineRoleExecutorDeps): RoleCallExecutor {
  const runClaudeCode =
    deps.runClaudeCode ??
    ((turn: ClaudeCodeRoleTurn) => productionClaudeCodeTurn(deps.appSettings, turn))
  const runCodex = deps.runCodex ?? productionCodexTurn
  const bound = deps.parentExecutionRunId ? { executionRunId: deps.parentExecutionRunId } : {}
  return {
    async call(request: RoleCallRequest, signal: AbortSignal): Promise<RoleCallResponse> {
      const engine = engineOfDeployment(request.deploymentId)
      if (!engine) {
        return {
          outcome: "error",
          errorClass: "invalid_request",
          message: `${request.deploymentId} does not run on an engine lane`,
        }
      }
      if (signal.aborted) return { outcome: "error", errorClass: "cancelled", message: "aborted" }
      if (deps.remoteWorkspace) {
        const { getRuntimeTranslator } = await import("@/lib/i18n/runtime-translator")
        const t = await getRuntimeTranslator("terminal.sshWorkspace.children")
        return {
          outcome: "error",
          errorClass: "invalid_request",
          message: t("fusionEngineRoleRefused"),
        }
      }
      if (await carriesPersonalContent(deps)) {
        return {
          outcome: "error",
          errorClass: "invalid_request",
          message: "personal content cannot be given to an engine role",
        }
      }
      const turn = engineTurnPrompt(request.messages)
      const systemPrompt = [
        turn.systemPrompt,
        request.jsonSchema ? jsonSystemInstruction(request.jsonSchema) : "",
      ]
        .filter(Boolean)
        .join("\n\n")

      if (engine.kind === "claude-code") {
        try {
          const run = () =>
            runClaudeCode({
              model: engine.modelId,
              systemPrompt,
              prompt: turn.prompt,
              ...(request.jsonSchema ? { jsonSchema: request.jsonSchema } : {}),
              cwd: deps.workspaceRoot,
              label: `Router + Fusion ${request.role}`,
              ...(deps.sessionId ? { sessionId: deps.sessionId } : {}),
              ...bound,
              signal,
            })
          const result = await (deps.sessionId
            ? getExecutionBroker().waitFor(deps.sessionId, run)
            : run())
          const text = claudeCodeAnswer(result, Boolean(request.jsonSchema))
          request.onDelta?.(text)
          return {
            outcome: "ok",
            text,
            usage: claudeCodeRawUsage(result.usage),
            semantics: ANTHROPIC_NATIVE_SEMANTICS,
            providerRequestId: result.messageId ?? null,
            finishReason: "stop",
          }
        } catch (error) {
          const retryAfter = (error as { retryAfterMs?: unknown } | null)?.retryAfterMs
          return {
            outcome: "error",
            errorClass: classifyClaudeCodeFailure(error),
            message: error instanceof Error ? error.message : String(error),
            ...(typeof retryAfter === "number" ? { retryAfterMs: retryAfter } : {}),
          }
        }
      }

      try {
        const result = await runCodex({
          agentId: engine.agentId,
          model: engine.modelId,
          systemPrompt,
          prompt: turn.prompt,
          cwd: deps.workspaceRoot,
          ...bound,
          signal,
        })
        if (signal.aborted) return { outcome: "error", errorClass: "cancelled", message: "aborted" }
        if (!result) {
          return {
            outcome: "error",
            errorClass: "not_sent",
            message: "the Codex configuration is not available",
          }
        }
        const { usage, semantics } = codexRawUsage(result)
        if (!result.success) {
          return {
            outcome: "error",
            errorClass: "timeout_after_send",
            message: result.error ?? "the Codex turn did not finish",
            usage,
            semantics,
          }
        }
        const text = result.finalResponse ?? ""
        request.onDelta?.(text)
        return {
          outcome: "ok",
          text,
          usage,
          semantics,
          providerRequestId: null,
          finishReason: "stop",
        }
      } catch (error) {
        return {
          outcome: "error",
          errorClass: signal.aborted ? "cancelled" : "timeout_after_send",
          message: error instanceof Error ? error.message : String(error),
        }
      }
    },
  }
}

/**
 * The run's executor: engine-lane deployments to their engine, every other
 * deployment to the AI SDK executor, as before.
 */
export function createDispatchingRoleCallExecutor(executors: {
  aiSdk: RoleCallExecutor
  engine: RoleCallExecutor
}): RoleCallExecutor {
  return {
    call(request, signal) {
      return engineOfDeployment(request.deploymentId)
        ? executors.engine.call(request, signal)
        : executors.aiSdk.call(request, signal)
    },
  }
}
