/**
 * `action.agent.turn` — run one full agent turn as a workflow step.
 *
 * Desktop (Tauri): rides the tool-enabled sidecar pipeline (the agent rail
 * with `toolsEnabled`), so the agent can call Bash/Read/Edit/plugin/MCP
 * tools subject to the existing per-tool approval gate and the
 * character's `allowedTools`. Web/mobile: degrades to a text-only
 * completion and reports `toolsAvailable: false` honestly — set
 * `requireTools: true` to fail instead of degrading.
 */

import type {
  StepExecutionContext,
  StepExecutionResult,
  WorkflowPiiGateMode,
} from "@cognia/plugin-contract/types/workflow/visual"
import { workflowNodeLedger } from "@/lib/workflow/nodes/ai/ai-prompt-routed"
import {
  runStructuredTurn,
  type SchemaViolationMode,
} from "@/lib/workflow/nodes/ai/structured-turn"
import type { ExecuteAgentConfig, ExecuteAgentResult } from "@/lib/ai/agent/agent-executor"
import {
  AGENT_CAPABILITY_GRANT_SCHEMA_VERSION,
  type AgentCapabilityGrantV1,
} from "@cognia/agent-config-types/agent-capability-grant"
import type { CaptureStreamEvent } from "@/lib/ai/agent/execution/capture-types"
import { guardWorkflowEgress } from "@/lib/workflow/runtime/egress-guard"
import { endsRun } from "@/lib/workflow/runtime/run-stop"
import { addAgentUsage } from "@/lib/ai/agent/structured-repair"

export { addAgentUsage }

export interface AgentTurnParams {
  prompt?: string
  /** Run as an existing persona (its prompt/model/tools/skills apply). */
  characterId?: string
  /** Used when no characterId — synthesised into an ephemeral persona. */
  systemPrompt?: string
  /** Model for this turn. With a characterId it heads the agent's model chain. */
  model?: string
  /** The provider `model` runs on. Without one, the provider that offers it. */
  provider?: string
  /**
   * Tool surface. Without a characterId it is the synthesised persona's allow
   * list; with one it restricts the agent's own resolved surface.
   */
  allowedTools?: string[]
  /** Tools this turn must never see, on top of the agent's own denials. */
  disallowedTools?: string[]
  /** Skills attached for this turn on top of the agent's own. */
  skillIds?: string[]
  /** Enabled MCP servers attached for this turn on top of the agent's subset. */
  mcpServerIds?: string[]
  /** Knowledge bases queried for this turn on top of the agent's own. */
  knowledgeBaseIds?: string[]
  /** Instructions appended after the agent's own prompt for this turn. */
  instructions?: string
  /** Permission cap. It can lower the agent's resolved mode, never raise it. */
  permissionCap?: "plan" | "default" | "acceptEdits"
  /** Upper bound on agent steps (text channel's AI-SDK maxSteps). */
  maxTurns?: number
  temperature?: number
  /** Wall-clock cap for the turn. Default 600s. */
  timeoutMs?: number
  /** Ask for the tool-enabled pipeline (default true). */
  toolsEnabled?: boolean
  /** Fail (non-retryable) instead of degrading when tools are unavailable. */
  requireTools?: boolean
  /** Working directory the tool-enabled run is scoped to. */
  cwd?: string
  /**
   * Optional JSON object schema the turn's output must satisfy. When set,
   * the turn parses + validates its reply, has a violating reply corrected once
   * (the reply alone: the task is not run again), and surfaces a validated
   * `object` alongside `text`.
   */
  outputSchema?: Record<string, unknown>
  /**
   * Behaviour when the output still violates the schema after the auto-fix
   * retry. `"fail"` (default) throws into the node's errorPolicy; `"soft"`
   * returns the unvalidated object with `schemaValid: false`.
   */
  onSchemaViolation?: SchemaViolationMode
  piiGate?: WorkflowPiiGateMode
}

const DEFAULT_TIMEOUT_MS = 600_000

function nonEmptyIds(ids: readonly string[] | undefined): string[] | undefined {
  const cleaned = (ids ?? []).map((id) => id.trim()).filter(Boolean)
  return cleaned.length > 0 ? [...new Set(cleaned)] : undefined
}

/**
 * The node's capability-injection fields as one grant, attributed to this
 * step. `instructions` is the already PII-guarded text. `undefined` when the
 * node injects nothing, so an un-customised node sends exactly what it did.
 */
export function agentTurnCapabilityGrant(
  params: AgentTurnParams,
  instructions: string | undefined,
  source: { workflowId: string; stepId: string }
): AgentCapabilityGrantV1 | undefined {
  const skills = nonEmptyIds(params.skillIds)
  const mcp = nonEmptyIds(params.mcpServerIds)
  const knowledge = nonEmptyIds(params.knowledgeBaseIds)
  const deny = nonEmptyIds(params.disallowedTools)
  const allow = params.allowedTools?.length ? [...params.allowedTools] : undefined
  const text = instructions?.trim()
  if (!skills && !mcp && !knowledge && !deny && !text && !params.permissionCap && !allow)
    return undefined
  return {
    schemaVersion: AGENT_CAPABILITY_GRANT_SCHEMA_VERSION,
    source: { kind: "workflow", id: `${source.workflowId}:${source.stepId}` },
    ...(skills ? { skills: { add: skills } } : {}),
    ...(mcp ? { mcpServers: { add: mcp } } : {}),
    ...(knowledge ? { knowledgeBases: { add: knowledge } } : {}),
    ...(deny || allow
      ? {
          tools: {
            ...(deny ? { deny } : {}),
            ...(allow ? { restrictTo: allow } : {}),
          },
        }
      : {}),
    ...(text ? { instructions: [text] } : {}),
    ...(params.permissionCap ? { permissionMode: params.permissionCap } : {}),
  }
}

/** Pinned copy — asserted by tests; the service path must fail with the same words. */
const REQUIRE_TOOLS_UNAVAILABLE_MESSAGE =
  "action.agent.turn: tools required but the desktop sidecar is unavailable " +
  "(web/mobile run). Unset 'requireTools' to allow the text-only fallback."

export async function runAgentTurn(ctx: StepExecutionContext): Promise<StepExecutionResult> {
  const params = ctx.params as AgentTurnParams
  const guarded = guardWorkflowEgress({
    securityContext: ctx.securityContext,
    sink: "model",
    requestedMode: params.piiGate,
    value: {
      prompt: params.prompt ?? "",
      systemPrompt: params.systemPrompt,
      instructions: params.instructions,
    },
  })
  const prompt = guarded.value.prompt.trim()
  if (!prompt) {
    throw nonRetryable("action.agent.turn requires a non-empty 'prompt'")
  }
  const toolsEnabled = params.toolsEnabled !== false
  const capabilityGrant = agentTurnCapabilityGrant(params, guarded.value.instructions, {
    workflowId: ctx.workflowId,
    stepId: ctx.stepId,
  })

  // ADR-0090: the unified service owns rail selection AND the requireTools
  // fail-before-spend. Its host truth comes from the resolver environment, so
  // the ad-hoc `isTauri()` precheck that used to live here is gone — it was a
  // second implementation of the same policy and could only drift.

  const { startSpan, endSpan } = await import("@cognia/agent-trace/emitter")
  const span = startSpan({
    operationName: "invoke_agent",
    providerName: "cognia.workflow",
    surface: "workflow",
    sessionId: ctx.runId,
    ...(ctx.traceId ? { traceId: ctx.traceId } : {}),
    ...(params.model ? { requestModel: params.model } : {}),
  })

  // The served provider and model let the run budget and the Runs UI price the
  // turn when the runtime reported no cost (ADR-0254 §6). Reported however the
  // step ends: a reply that fails its schema was paid for all the same.
  let spent: Pick<ExecuteAgentResult, "usage" | "servedBy"> = {}
  const servedModel = () => spent.servedBy?.modelId ?? params.model
  const reportSpent = () => {
    const { usage, servedBy } = spent
    if (!usage) return
    ctx.reportUsage?.({
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
      ...(usage.cacheCreationTokens !== undefined
        ? { cacheCreationTokens: usage.cacheCreationTokens }
        : {}),
      ...(servedBy ? { providerId: servedBy.providerId } : {}),
      ...(servedModel() ? { modelId: servedModel() } : {}),
      ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
    })
  }
  const spanUsage = () => ({
    ...(spent.usage
      ? {
          usage: {
            inputTokens: spent.usage.inputTokens,
            outputTokens: spent.usage.outputTokens,
            cacheReadTokens: spent.usage.cacheReadTokens ?? 0,
            cacheCreationTokens: spent.usage.cacheCreationTokens ?? 0,
          },
        }
      : {}),
    ...(servedModel() ? { responseModel: servedModel() } : {}),
  })

  try {
    const { getSettings } = await import("@/lib/db/settings")
    // Provider snapshot for the text channel (the sidecar channel resolves
    // its own provider through resolveSendOptions).
    const settings = await getSettings().catch(() => undefined)
    // Read verified invocation identity from the durable run, never node params
    // or trigger payload. Public entrypoints must not inherit desktop access.
    const { resolveWorkflowKnowledgeAccess } = await import("@/lib/workflow/knowledge/access")
    const knowledgeAccess = await resolveWorkflowKnowledgeAccess(ctx)

    // Single turn runner through the unified service: `surface` and
    // `requireTools` become resolver policy, and the host-unavailable failure
    // is remapped so the node keeps its pinned error copy.
    const runTurn = async (
      turnPrompt: string,
      cfg: ExecuteAgentConfig
    ): Promise<ExecuteAgentResult & { degradedReason?: string }> => {
      const [
        { executeAgentTurn, AgentHostUnavailableError },
        { resolveAgentExecutionEnvironment },
      ] = await Promise.all([
        import("@/lib/ai/agent/execution/agent-execution-service"),
        import("@/lib/ai/agent/execution/host-environment"),
      ])
      try {
        return await executeAgentTurn(
          turnPrompt,
          {
            ...cfg,
            ledger: workflowNodeLedger(ctx),
            parentRunId: `execution:workflow:${ctx.runId}`,
          },
          resolveAgentExecutionEnvironment(),
          {
            surface: "workflow-agent-turn",
            ...(cfg.toolsEnabled !== false && params.requireTools !== undefined
              ? { requireTools: params.requireTools }
              : {}),
            identity: { sessionId: ctx.runId },
          }
        )
      } catch (err) {
        if (err instanceof AgentHostUnavailableError) {
          throw nonRetryable(REQUIRE_TOOLS_UNAVAILABLE_MESSAGE)
        }
        throw err
      }
    }

    const providers = settings
      ? {
          defaultProvider: settings.defaultProvider,
          defaultModel: settings.defaultModel,
          providerSettings:
            settings.providerSettings as NonNullable<ExecuteAgentConfig>["providerSettings"],
          customProviders:
            settings.customProviders as NonNullable<ExecuteAgentConfig>["customProviders"],
          modelMappings: settings.modelMappings,
          routingConfig: settings.routingConfig,
          autoRouting: settings.autoRouting,
        }
      : {}
    const baseOptions = {
      systemPrompt: guarded.value.systemPrompt,
      model: params.model,
      ...(params.provider ? { provider: params.provider } : {}),
      maxSteps: params.maxTurns,
      temperature: params.temperature,
      abortSignal: ctx.signal,
      toolsEnabled,
      characterId: params.characterId,
      cwd: params.cwd,
      allowedTools: params.allowedTools,
      grantSource: { kind: "workflow" as const, id: `${ctx.workflowId}:${ctx.stepId}` },
      ...(capabilityGrant ? { capabilityGrants: [capabilityGrant] } : {}),
      timeoutMs: params.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      permissionCeiling: ctx.securityContext?.permissionCeiling,
      ...(knowledgeAccess ? { knowledgeAccess } : {}),
      onDelta: ctx.emitStream,
      onEvent: (event: CaptureStreamEvent) => {
        if (event.type === "commentary-delta" && event.delta) {
          ctx.emitCommentary?.(event.delta)
        }
      },
      ...providers,
    }

    /**
     * Have the model that wrote `draft` put it into the required shape. The
     * turn may have acted, so its task is not sent again and no tool, skill or
     * knowledge is at hand: a correction can only reword what came back. A
     * correction that cannot be made leaves the draft, and what is wrong with it.
     */
    let redacted = guarded.redacted
    const correct = async (
      draft: ExecuteAgentResult,
      fix: string,
      schema: Record<string, unknown>
    ): Promise<ExecuteAgentResult | undefined> => {
      const model = draft.servedBy?.modelId ?? params.model
      const provider = draft.servedBy?.providerId ?? params.provider
      if (!draft.text.trim() || !model || !provider) return undefined
      try {
        const repair = guardWorkflowEgress({
          securityContext: ctx.securityContext,
          sink: "model",
          requestedMode: params.piiGate,
          value: `${draft.text}\n\n${fix}`,
        })
        const fixed = await runTurn(repair.value, {
          ...providers,
          provider,
          model,
          // The pair is settled: no alias may send the draft elsewhere.
          modelMappings: [],
          toolsEnabled: false,
          outputFormat: { type: "json_schema", schema },
          abortSignal: ctx.signal,
          timeoutMs: params.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        })
        redacted ||= repair.redacted
        return fixed
      } catch (err) {
        if (ctx.signal.aborted || endsRun(err)) throw err
        ctx.log(
          "warn",
          `action.agent.turn: the reply could not be corrected: ${err instanceof Error ? err.message : String(err)}`
        )
        return undefined
      }
    }

    // Typed-output path: parse + validate + one bounded correction.
    // Usage is accumulated across every model call (the correction counts).
    const outputSchema = params.outputSchema
    let result: ExecuteAgentResult
    let structured: { object: unknown; schemaValid: boolean; schemaErrors?: string[] } | undefined

    if (outputSchema && Object.keys(outputSchema).length > 0) {
      let reply: ExecuteAgentResult | undefined
      const outcome = await runStructuredTurn({
        outputSchema,
        onSchemaViolation: params.onSchemaViolation,
        runOnce: async (fix) => {
          if (!reply || !fix) {
            reply = await runTurn(prompt, {
              ...baseOptions,
              outputFormat: { type: "json_schema", schema: outputSchema },
            })
            spent = reply
          } else {
            const fixed = await correct(reply, fix, outputSchema)
            if (fixed) {
              reply = {
                ...reply,
                text: fixed.text,
                object: fixed.object,
                parseError: fixed.parseError,
                finishReason: fixed.finishReason,
                ...(fixed.usage ? { usage: addAgentUsage(reply.usage, fixed.usage) } : {}),
              }
              spent = reply
            }
          }
          return { object: reply.object, parseError: reply.parseError }
        },
      })
      result = reply!
      structured = {
        object: outcome.object,
        schemaValid: outcome.schemaValid,
        ...(outcome.schemaErrors ? { schemaErrors: outcome.schemaErrors } : {}),
      }
    } else {
      result = await runTurn(prompt, baseOptions)
      spent = result
    }

    const degradedReason = (result as { degradedReason?: string }).degradedReason
    if (toolsEnabled && !result.toolsAvailable) {
      ctx.log(
        "warn",
        "action.agent.turn: tools were requested but the sidecar is unavailable — " +
          "ran as a text-only completion (no tool calls were possible)." +
          (degradedReason ? ` [degradedReason: ${degradedReason}]` : "")
      )
    }

    endSpan(span.spanId, { ...spanUsage(), outputPreview: result.text.slice(0, 200) })

    return {
      output: {
        text: result.text,
        channel: result.channel,
        toolsAvailable: result.toolsAvailable,
        ...(degradedReason ? { degradedReason } : {}),
        ...(result.finishReason ? { finishReason: result.finishReason } : {}),
        ...(result.usage ? { usage: result.usage } : {}),
        ...(redacted ? { piiRedacted: true } : {}),
        ...(structured
          ? {
              object: structured.object,
              schemaValid: structured.schemaValid,
              ...(structured.schemaErrors ? { schemaErrors: structured.schemaErrors } : {}),
            }
          : {}),
      },
    }
  } catch (err) {
    endSpan(span.spanId, {
      ...spanUsage(),
      errorType: err instanceof Error ? err.name : "Error",
      errorMessage: err instanceof Error ? err.message : String(err),
    })
    throw err
  } finally {
    reportSpent()
  }
}

function nonRetryable(message: string): Error {
  const err = new Error(message)
  ;(err as Error & { retryable: boolean }).retryable = false
  return err
}
