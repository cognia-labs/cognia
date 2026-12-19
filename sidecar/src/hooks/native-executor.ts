import { PERSONAL_EGRESS_DENIAL } from "@cognia/agent-contracts/personal-egress"
import { BUILTIN_TOOL_NAMES, type Options } from "@anthropic-ai/claude-agent-sdk"
import { FenceDeniedError, type WorkerToolAdmission } from "../policy/fence/admission.ts"
import { personalToolDenied } from "../policy/personal-egress.ts"
import {
  HOOK_PII_BLOCK_REASON,
  errorMessage,
  fencedHookOutcome,
  type HookHandler,
  type HookOutcome,
  type NativeHookContext,
  type HookInput,
  type HookOutput,
} from "./kernel/types.ts"
export interface NativeHookResult {
  type: string
  subtype?: string
  total_cost_usd?: number
  is_error?: boolean
  result?: unknown
  /** A `result` event's spend; other events carry their own shapes. */
  usage?: unknown
}

/** What a `result` event reported spending (the other events' `usage` is the SDK's own shape). */
function resultUsage(result: NativeHookResult | undefined): StepUsage | undefined {
  return result?.type === "result" && result.usage && typeof result.usage === "object"
    ? (result.usage as StepUsage)
    : undefined
}
export interface NativeHookQuery extends AsyncIterable<NativeHookResult> {
  close?(): void
  interrupt?(): Promise<unknown>
}
export type NativeHookQueryInput = {
  prompt: string
  options: Pick<
    Options,
    | "cwd"
    | "env"
    | "model"
    | "fallbackModel"
    | "mcpServers"
    | "tools"
    | "allowedTools"
    | "disallowedTools"
    | "maxTurns"
    | "maxBudgetUsd"
    | "persistSession"
    | "settingSources"
    | "settingsDelivery"
    | "pathToClaudeCodeExecutable"
    | "hooks"
    | "sandbox"
  >
}
export interface NativeHookOptions {
  queryFn?: (input: NativeHookQueryInput) => NativeHookQuery
  /** Resolve the host-owned Claude executable for packaged/embedded builds. */
  resolveExecutable?: () => string | undefined
  cwd?: Options["cwd"]
  /** Static env map or lazy getter so late env overlays (e.g. incognito private home) apply. */
  env?: Options["env"] | (() => Options["env"])
  model?: Options["model"]
  fallbackModel?: Options["fallbackModel"]
  mcpServers?: Options["mcpServers"]
  allowedTools?: Options["allowedTools"]
  maxBudgetUsd?: number
  /** The model-backed hooks' dollar cap, reserved from before each query. */
  budget?: HoldPool
  /**
   * The turn's ADR-0243 hold: each query reserves from it, settles the tokens
   * it used, and ends by the turn's deadline. Absent when the turn has none.
   */
  turnBudget?: HookTurnBudget
  /**
   * The parent run's tool surface, read when an `agent` hook runs: the nested
   * query inherits it and may use nothing outside it.
   */
  parentToolSurface?: () => { tools?: Options["tools"]; disallowedTools?: string[] }
  /** Call one tool of one configured MCP server directly: an `mcp_tool` hook. */
  callMcpTool?: McpToolCaller
  redact?: (value: string) => string
  piiGate?: (value: unknown) => boolean
  personalEgressFenced?: () => boolean
  /**
   * The session's worker-dispatch admission (ADR-0244 WP2b). A model-backed
   * hook runs its own query whose tools never reach the outer PreToolUse, so
   * each nested tool passes admission here.
   */
  workerToolAdmission?: WorkerToolAdmission
}
/** The turn's token hold as a model-backed hook draws on it. */
export interface HookTurnBudget {
  reserve(signal?: AbortSignal): Promise<PoolHold | PoolRefusal>
  settle(hold: PoolHold, usedTokens: number | undefined): void
  readonly deadlineAt: number | undefined
}

export type McpToolCaller = (call: {
  server: string
  tool: string
  input: Record<string, unknown>
  signal: AbortSignal
}) => Promise<unknown>

type Redact = (value: string) => string
type PiiGate = (value: unknown) => boolean

import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk"
import { hookFailure } from "@cognia/hooks-kernel"
import { hasNoLeakingPiiDeep, redactText } from "@cognia/redact"
import {
  createHoldPool,
  type HoldPool,
  type PoolHold,
  type PoolRefusal,
} from "../shared/hold-pool.ts"
import { usageTokens, type StepUsage } from "../shared/usage-tokens.ts"

const DEFAULT_HOOK_BUDGET_USD = 0.25
export const HOOK_BUDGET_EXHAUSTED = "Hook model budget exhausted"
export const TURN_BUDGET_EXHAUSTED = "This run's budget is used up."

/**
 * The model-backed hooks' dollar cap for a session (ADR-0040, D14): each query
 * reserves everything left before it runs, so parallel hooks wait for each
 * other instead of reading the same balance, and settles what it reported —
 * or the whole reservation when it stopped without saying.
 */
export function createHookBudgetGovernor(maxBudgetUsd = DEFAULT_HOOK_BUDGET_USD): HoldPool {
  return createHoldPool(
    typeof maxBudgetUsd === "number" && Number.isFinite(maxBudgetUsd) && maxBudgetUsd > 0
      ? maxBudgetUsd
      : DEFAULT_HOOK_BUDGET_USD
  )
}

/**
 * A model-backed hook's deadline: its configured `timeout` (seconds), or
 * Claude Code's defaults — 30 s for `prompt`, 60 s for `agent`, and the 30 s
 * every tool-like hook gets here for `mcp_tool` — capped at 600 s.
 */
const MODEL_HOOK_DEFAULT_TIMEOUT_SECS: Readonly<Record<string, number>> = {
  prompt: 30,
  agent: 60,
  mcp_tool: 30,
}
const MODEL_HOOK_TIMEOUT_CAP_SECS = 600

export function modelHookTimeoutMs(handler: HookHandler): number {
  const configured =
    typeof handler.timeout === "number" && Number.isFinite(handler.timeout) && handler.timeout > 0
      ? handler.timeout
      : (MODEL_HOOK_DEFAULT_TIMEOUT_SECS[handler.type ?? ""] ?? 30)
  return Math.min(configured, MODEL_HOOK_TIMEOUT_CAP_SECS) * 1000
}

/** Whether an `agent` hook may call `toolName` under the parent's auto-approved list. */
function inheritedToolPermitted(toolName: string, allowedTools: readonly string[] | undefined) {
  if (!allowedTools) return true
  return allowedTools.some((entry) => {
    const bare = entry.split("(", 1)[0]!.trim()
    return bare === toolName || (bare.startsWith("mcp__") && toolName.startsWith(`${bare}__`))
  })
}

/** The text an MCP tool result carries, as a hook decision is read from it. */
function mcpResultText(result: unknown): string {
  if (typeof result === "string") return result
  const record = result && typeof result === "object" ? (result as Record<string, unknown>) : {}
  if (record.structuredContent !== undefined) return JSON.stringify(record.structuredContent)
  if (Array.isArray(record.content)) {
    return record.content
      .map((part) =>
        part && typeof part === "object" && (part as { type?: unknown }).type === "text"
          ? String((part as { text?: unknown }).text ?? "")
          : ""
      )
      .join("")
  }
  return result === undefined ? "" : JSON.stringify(result)
}

function handlerPrompt(handler: HookHandler, payloadJson: string) {
  const origin = '<hook-origin depth="1" />'
  if (handler.type === "prompt") {
    return `${origin}\nEvaluate this lifecycle hook. Return only Claude hook decision JSON.\nInstruction: ${handler.prompt}\nEvent payload: ${payloadJson}`
  }
  return `${origin}\nRun this lifecycle hook agent task. Return only Claude hook decision JSON when finished.\nTask: ${handler.prompt}\nEvent payload: ${payloadJson}`
}

function redactProviderText(value: unknown, redact: Redact, piiGate: PiiGate) {
  try {
    const redacted = redact(String(value))
    return piiGate(redacted) ? redacted : null
  } catch {
    return null
  }
}

function redactToolResponse(
  value: unknown,
  redact: Redact,
  piiGate: PiiGate
): { ok: false } | { ok: true; value: unknown } {
  let serialized
  try {
    serialized = JSON.stringify(value)
  } catch {
    return { ok: false }
  }
  if (serialized === undefined) serialized = String(value ?? "")
  try {
    const redacted = redact(serialized)
    if (!piiGate(redacted)) return { ok: false }
    return { ok: true, value: JSON.parse(redacted) }
  } catch {
    return { ok: false }
  }
}

function nestedPiiHooks(redact: Redact, piiGate: PiiGate) {
  return {
    PostToolUse: [
      {
        hooks: [
          async (input: HookInput): Promise<HookOutput> => {
            const result = redactToolResponse(input?.tool_response, redact, piiGate)
            if (!result.ok) {
              return { decision: "block", reason: HOOK_PII_BLOCK_REASON }
            }
            return {
              hookSpecificOutput: {
                hookEventName: "PostToolUse",
                updatedToolOutput: result.value,
              },
            }
          },
        ],
      },
    ],
    PostToolUseFailure: [
      {
        hooks: [
          async (input: HookInput): Promise<HookOutput> => {
            const rawError = String(input?.error ?? "")
            const safeError = redactProviderText(rawError, redact, piiGate)
            // Failure hooks cannot rewrite `error`, so any required redaction
            // must stop the nested turn before the raw value reaches a model.
            if (safeError === null || safeError !== rawError) {
              return { decision: "block", reason: HOOK_PII_BLOCK_REASON }
            }
            return {}
          },
        ],
      },
    ],
  }
}

/**
 * SDK-native adapter for Claude's model-backed hook handlers (ADR-0040,
 * 2026-11-24 amendment, D14):
 *
 *   - `mcp_tool` calls its one tool directly, with no model, connecting only
 *     its server.
 *   - `prompt` runs one turn with no tools and no MCP servers.
 *   - `agent` inherits the parent run's tool surface and MCP servers, and a
 *     PreToolUse refuses any tool outside the parent's auto-approved list: the
 *     nested query has no one to ask.
 *
 * Each query reserves from the hooks' dollar cap and from the turn's hold
 * before it runs, and settles what it reported afterwards — the whole
 * reservation when it stopped without a result. The configured timeout (or the
 * turn's deadline, if sooner) ends it. Nested queries load no settings and
 * register only redaction boundaries, which marks them as hook-origin depth 1
 * and makes model-hook recursion impossible by construction.
 */
export function createNativeHookExecutor({
  queryFn = sdkQuery,
  resolveExecutable,
  cwd,
  env,
  model,
  fallbackModel,
  mcpServers,
  allowedTools,
  maxBudgetUsd,
  budget = createHookBudgetGovernor(maxBudgetUsd),
  turnBudget,
  parentToolSurface,
  callMcpTool,
  redact = (value) => redactText(value).redacted,
  piiGate = hasNoLeakingPiiDeep,
  personalEgressFenced = () => false,
  workerToolAdmission,
}: NativeHookOptions = {}) {
  return async function executeNativeHook(
    handler: HookHandler,
    payloadJson: string,
    context: NativeHookContext = {}
  ): Promise<HookOutcome> {
    if (personalEgressFenced() && handler.type === "mcp_tool")
      return fencedHookOutcome(context.eventName, handler.type)
    if (workerToolAdmission) {
      try {
        workerToolAdmission.assertOpen()
      } catch (error) {
        if (!(error instanceof FenceDeniedError)) throw error
        return { block: error.message }
      }
    }
    if ((context.depth ?? 0) >= 1) {
      return { warning: "hook recursion depth exceeded (maximum 1)" }
    }

    // The deadline: the handler's timeout, or the turn's, whichever is first.
    const timeoutMs = modelHookTimeoutMs(handler)
    const deadlineAt = Math.min(Date.now() + timeoutMs, turnBudget?.deadlineAt ?? Infinity)
    const controller = new AbortController()
    let timedOut = false
    const onOuterAbort = () => controller.abort(context.signal?.reason)
    if (context.signal?.aborted) onOuterAbort()
    else context.signal?.addEventListener?.("abort", onOuterAbort, { once: true })
    const timer = setTimeout(
      () => {
        timedOut = true
        controller.abort(new Error("hook deadline"))
      },
      Math.max(0, deadlineAt - Date.now())
    )
    timer.unref?.()
    const stopped = (): HookOutcome =>
      timedOut ? hookFailure.timeout(timeoutMs) : hookFailure.aborted()
    try {
      if (handler.type === "mcp_tool") return await runMcpTool(handler, controller.signal, stopped)
      return await runModelHook(
        handler,
        payloadJson,
        controller.signal,
        deadlineAt,
        stopped,
        context.timings
      )
    } finally {
      clearTimeout(timer)
      context.signal?.removeEventListener?.("abort", onOuterAbort)
    }
  }

  async function runMcpTool(
    handler: HookHandler,
    signal: AbortSignal,
    stopped: () => HookOutcome
  ): Promise<HookOutcome> {
    const server = typeof handler.server === "string" ? handler.server : ""
    const tool = typeof handler.tool === "string" ? handler.tool : ""
    if (!server || !tool)
      return { warning: "mcp_tool hook is missing its server or tool", failure: "invalid" }
    if (!callMcpTool) return hookFailure.unavailable("mcp_tool")
    if (signal.aborted) return stopped()
    const input =
      handler.input && typeof handler.input === "object" && !Array.isArray(handler.input)
        ? (handler.input as Record<string, unknown>)
        : {}
    const aborted = new Promise<"stopped">((resolve) =>
      signal.addEventListener("abort", () => resolve("stopped"), { once: true })
    )
    let result: unknown
    try {
      result = await Promise.race([callMcpTool({ server, tool, input, signal }), aborted])
    } catch (error) {
      if (signal.aborted) return stopped()
      return { warning: `hook mcp_tool failed: ${errorMessage(error)}`, failure: "crash" }
    }
    if (result === "stopped") return stopped()
    const text = mcpResultText(result)
    if (result && typeof result === "object" && (result as { isError?: unknown }).isError === true)
      return { warning: `hook mcp_tool failed: ${text}`, failure: "crash" }
    return { output: text }
  }

  async function runModelHook(
    handler: HookHandler,
    payloadJson: string,
    signal: AbortSignal,
    deadlineAt: number,
    stopped: () => HookOutcome,
    timings: NativeHookContext["timings"]
  ): Promise<HookOutcome> {
    const isPrompt = handler.type === "prompt"
    const surface = isPrompt ? undefined : parentToolSurface?.()
    const permittedTools = isPrompt ? [] : allowedTools
    const prompt = redactProviderText(handlerPrompt(handler, payloadJson), redact, piiGate)
    if (prompt === null || !piiGate(permittedTools ?? [])) {
      return { block: HOOK_PII_BLOCK_REASON }
    }

    // Reserve before the query: the dollar cap, then the turn's hold.
    const start = timings && performance.now()
    let dollars: PoolHold | PoolRefusal | undefined
    let tokens: PoolHold | PoolRefusal | undefined
    try {
      dollars = await budget.reserve({ signal, deadlineAt })
      if (dollars === "exhausted") return { block: HOOK_BUDGET_EXHAUSTED }
      if (typeof dollars !== "object") return stopped()
      tokens = await turnBudget?.reserve(signal)
    } catch (error) {
      if (typeof dollars === "object") budget.settle(dollars, 0)
      throw error
    } finally {
      if (timings && start !== undefined) timings.budgetWaitMs = performance.now() - start
    }
    if (tokens !== undefined && typeof tokens !== "object") {
      budget.settle(dollars, 0)
      if (tokens === "exhausted") return { block: TURN_BUDGET_EXHAUSTED }
      if (tokens === "deadline") return hookFailure.timeout(Math.max(0, deadlineAt - Date.now()))
      return stopped()
    }
    let result: NativeHookResult | undefined
    let failure: string | undefined
    try {
      ;({ result, failure } = await runQuery(
        handler,
        prompt,
        signal,
        tokens,
        dollars,
        surface,
        permittedTools
      ))
    } finally {
      // A stop without a result is charged the whole reservation.
      budget.settle(
        dollars,
        typeof result?.total_cost_usd === "number" ? result.total_cost_usd : undefined
      )
      const usage = resultUsage(result)
      if (tokens) turnBudget!.settle(tokens, usage ? usageTokens(usage) : undefined)
    }
    if (signal.aborted) return stopped()
    if (failure !== undefined) return { warning: `hook ${handler.type} failed: ${failure}` }
    if (!result) return { warning: `hook ${handler.type} produced no result` }
    if (result.is_error || result.subtype !== "success") {
      return { warning: `hook ${handler.type} failed: ${result.subtype ?? "unknown error"}` }
    }
    return { output: typeof result.result === "string" ? result.result : "" }
  }

  async function runQuery(
    handler: HookHandler,
    prompt: string,
    signal: AbortSignal,
    tokens: PoolHold | undefined,
    dollars: PoolHold,
    surface: { tools?: Options["tools"]; disallowedTools?: string[] } | undefined,
    permittedTools: string[] | undefined
  ): Promise<{ result?: NativeHookResult; failure?: string }> {
    const isPrompt = handler.type === "prompt"
    let q: NativeHookQuery
    try {
      const resolvedEnv = typeof env === "function" ? env() : env
      const executable = resolveExecutable?.()
      q = queryFn({
        prompt,
        options: {
          cwd,
          ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
          // Direct callers can omit env, in which case SDK query would inherit
          // ambient watchdog settings without an invocation deadline.
          env: Object.fromEntries(
            Object.entries(resolvedEnv ?? process.env).filter(
              ([name]) => !/^CLAUDE_CODE_RETRY_WATCHDOG/i.test(name)
            )
          ),
          model: handler.model ?? model,
          fallbackModel,
          // A prompt hook gets no tools and no servers at all; an agent hook
          // the parent run's.
          mcpServers: isPrompt ? {} : mcpServers,
          ...(isPrompt
            ? { tools: [] }
            : surface?.tools !== undefined
              ? { tools: surface.tools }
              : {}),
          ...(surface?.disallowedTools ? { disallowedTools: surface.disallowedTools } : {}),
          allowedTools: permittedTools,
          maxTurns: handler.type === "agent" ? 3 : 1,
          maxBudgetUsd: dollars.amount,
          persistSession: false,
          settingSources: [],
          settingsDelivery: "initialize",
          sandbox: { allowNestedUserNamespaces: false },
          hooks: {
            ...nestedPiiHooks(redact, piiGate),
            PreToolUse: [
              {
                hooks: [
                  async (input) => {
                    const toolName = "tool_name" in input ? input.tool_name : ""
                    // The nested query has no approval callback: a tool outside
                    // what this hook type may use is refused here.
                    if (isPrompt || !inheritedToolPermitted(toolName, permittedTools))
                      return {
                        hookSpecificOutput: {
                          hookEventName: "PreToolUse",
                          permissionDecision: "deny",
                          permissionDecisionReason: isPrompt
                            ? "A prompt hook has no tools"
                            : `${toolName} is outside the tools this run allows`,
                        },
                      }
                    if (
                      personalToolDenied(
                        toolName,
                        { personalEgressFenced: personalEgressFenced() },
                        BUILTIN_TOOL_NAMES
                      )
                    )
                      return {
                        hookSpecificOutput: {
                          hookEventName: "PreToolUse",
                          permissionDecision: "deny",
                          permissionDecisionReason: PERSONAL_EGRESS_DENIAL,
                        },
                      }
                    if (!workerToolAdmission) return {}
                    try {
                      // The nested query has no approval callback, so this
                      // hook is the last check before its tool executes.
                      await workerToolAdmission.admit(
                        toolName,
                        "tool_use_id" in input && typeof input.tool_use_id === "string"
                          ? input.tool_use_id
                          : undefined
                      )
                      workerToolAdmission.assertAllowed()
                      return {}
                    } catch (error) {
                      if (!(error instanceof FenceDeniedError)) throw error
                      return {
                        continue: false,
                        stopReason: error.code,
                        hookSpecificOutput: {
                          hookEventName: "PreToolUse",
                          permissionDecision: "deny",
                          permissionDecisionReason: error.message,
                        },
                      }
                    }
                  },
                ],
              },
            ],
          } as Options["hooks"],
        },
      })
    } catch (error) {
      return { failure: String(errorMessage(error)) }
    }

    // The SDK's close terminates its subprocess. An interrupt-only adapter can
    // still hang in next(), so the caller must not wait for it to acknowledge.
    const cancelled = Promise.withResolvers<void>()
    const onAbort = () => {
      cancelled.resolve()
      if (q.close) q.close()
      else void q.interrupt?.().catch(() => {})
    }
    if (signal.aborted) {
      onAbort()
      return {}
    }
    signal.addEventListener("abort", onAbort, { once: true })
    let result: NativeHookResult | undefined
    // The turn's hold caps the tokens this query may spend; past it, stop.
    // The SDK repeats a message's usage on each of its content blocks, so the
    // latest report per message replaces the earlier.
    let spentTokens = 0
    const byMessage = new Map<string, number>()
    const consume = async () => {
      for await (const event of q) {
        if (signal.aborted) return
        if (event?.type === "result") result = event
        const message = (event as { message?: { id?: string; usage?: StepUsage } })?.message
        if (tokens && Number.isFinite(tokens.amount) && message?.usage) {
          const reported = usageTokens(message.usage)
          spentTokens += message.id ? reported - (byMessage.get(message.id) ?? 0) : reported
          if (message.id) byMessage.set(message.id, reported)
          if (spentTokens >= tokens.amount) {
            onAbort()
            return
          }
        }
      }
    }
    try {
      await Promise.race([consume(), cancelled.promise])
      // An unconfirmed stop consumes the entire reservation. Late reports
      // cannot refund it or influence the decision.
      if (signal.aborted) return {}
    } catch (error) {
      return { ...(result ? { result } : {}), failure: String(errorMessage(error)) }
    } finally {
      signal.removeEventListener("abort", onAbort)
    }
    return result ? { result } : {}
  }
}
