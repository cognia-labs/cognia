// AI SDK tool bridge for the non-Anthropic dispatch path.
//
// The Anthropic dispatcher hands built-in tools + plugin tools to the Claude
// Agent SDK as in-process MCP servers. The AI SDK has no MCP-server concept for
// `streamText`, so we convert the SAME built-in tool definitions (and the
// renderer-proxied plugin tools) into native AI SDK `tool()` objects keyed by
// name. This is what lets local / OpenAI / Gemini models actually call tools in
// the main chat — previously the ai-sdk path was text-only.
//
// Tool execution runs through the rail's permission gate
// (src/policy/permission/ai-sdk-gate.ts), so a local model can't silently run
// shell/process tools.

import { asSchema, tool, jsonSchema } from "ai"
import type { Tool } from "ai"
import { z } from "zod"
import { randomUUID } from "node:crypto"

import { collectCogniaToolDefs } from "../builtin/registry.ts"
import {
  BUILTIN_SERVER_NAME as SERVER_NAME,
  READ_ONLY_TOOL_NAMES,
} from "../../policy/tool-catalog/catalog.ts"
import {
  EXIT_PLAN_TOOL_NAME,
  PLUGIN_TOOLS_SERVER_NAME,
  qualifiedToolName,
} from "../../policy/tool-catalog/names.ts"
import {
  DEFAULT_BUILTIN_TOOL_TIMEOUT_MS,
  runWithReadDeadline,
} from "../middleware/read-only-timeout.ts"

import { createPlanRelay, relayPluginCall } from "../plugin/proxy.ts"
import { MAX_TIMEOUT_MS, type BashPolicy } from "../builtin/core-files/bash.ts"
import { SESSION_TASK_TOOL_NAMES } from "../builtin/core-files/tasks.ts"
import { jsonSchemaPropToZod } from "../plugin/json-schema-zod.ts"
import { parseToolArgs } from "../kernel/args.ts"
import {
  createToolPermissionGate,
  hasBoundSandboxTool,
} from "../../policy/permission/ai-sdk-gate.ts"
import { isAiSdkPlanTool } from "../../policy/permission/ladder.ts"
import {
  SANDBOXED_TOOLS_PLUGIN_ID,
  SANDBOX_EXECUTED_TOOL_NAMES,
} from "../../policy/permission/permission-classes.ts"
import type { ToolLifecycleHooks } from "../../shared/tool-lifecycle-hooks.ts"
import { createPreMutationReporter } from "../middleware/file-checkpoint.ts"
import { createDoomLoopGuard } from "../../policy/doom-loop.ts"
import { prepareModelToolOutput as assertModelSafeToolOutput } from "../../policy/content-safety.ts"
import { assertSafeToolDefinitions } from "@cognia/content-safety"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { markAiSdkToolSource } from "./ai-sdk-tool-search.ts"
import { CORE_ALWAYS_LOAD_HOST_TOOLS } from "../../policy/tool-search.ts"
import { builtinToModelOutput, callToolResultToText, hasRichContentBlock } from "./ai-sdk-output.ts"
import { passesToolLists } from "./allow-list.ts"
import { tool as builtinTool, type ToolArgs, type ToolDefinition } from "../kernel/define.ts"
import { toolError, toolText } from "../kernel/result.ts"
import type { ReadTracker } from "../state/read-tracker.ts"
import type { SessionTaskStore } from "../state/tasks.ts"
import type { HostRpcCaller, SessionBgShellRegistry } from "../state/host-background-shells.ts"
import type { BackgroundDelivery } from "../state/background-shells.ts"
import type { BashSpillStore } from "../state/bash-spill.ts"
import type { PendingPluginToolCalls, PluginToolManifestEntry } from "../plugin/proxy.ts"
import type { ToolPermissionGate } from "../../policy/permission/ai-sdk-gate.ts"
import type { PendingApproval } from "../../policy/permission/approval.ts"
import type { PermissionSendOptions } from "../../policy/permission/ladder.ts"
import type { DoomLoopGuard } from "../../policy/doom-loop.ts"
import type { ProcessSandboxScope } from "../../platform/process/exec.ts"
import type { LazyLspResolver } from "../../services/lsp/lazy-resolver.ts"
import type { SessionCodeIndex } from "../../services/code-graph/lazy-resolver.ts"
import type { VerificationBudget } from "../../shared/verification-budget.ts"
import type { WorkerToolAdmission } from "../../policy/fence/admission.ts"

/** An AI SDK tool as this adapter builds it. */
type AiSdkTool = Tool

type ModelSchema = Awaited<ReturnType<typeof asSchema>["jsonSchema"]>

// Self-describing fields on the first-party core account for several hundred
// tokens. Keep units, paging, scope and lifetime hints. Walk schemas only:
// "description" is itself a valid property name on Bash and ask_user options.
const KEEP_FIELD_HINTS = new Set([
  "column",
  "offset",
  "limit",
  "timeout",
  "timeoutSeconds",
  "viewRange",
  "detach",
  "readable",
  "writable",
  "network",
  "networkHosts",
])
function conciseFields(schema: ModelSchema, field?: string): ModelSchema {
  const result = { ...schema }
  if (field && !KEEP_FIELD_HINTS.has(field)) delete result.description
  if (schema.properties) {
    result.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([name, value]) => [
        name,
        typeof value === "boolean" ? value : conciseFields(value, name),
      ])
    )
  }
  if (typeof schema.items === "object" && !Array.isArray(schema.items)) {
    result.items = conciseFields(schema.items)
  }
  return result
}

function compactFirstPartySchema(definition: AiSdkTool) {
  const original = asSchema(definition.inputSchema)
  definition.inputSchema = jsonSchema(
    async () => conciseFields(await original.jsonSchema),
    original.validate ? { validate: original.validate } : {}
  )
}

// Runtime classification uses the adapter's actual registered object, never a
// model-facing name or self-declared tool metadata.
const toolPolicyNames = new WeakMap<object, string>()
export function aiSdkToolPolicyName(definition: object): string | undefined {
  return toolPolicyNames.get(definition)
}

/** The turn and attempt a plugin tool call is stamped with. */
export interface TurnIdentity {
  turnId?: string | undefined
  attemptId?: string | undefined
}

/**
 * The post-call review: the updated output, or undefined/null to pass it
 * through. `input` is what the call ran with (the gate's resolved input), for
 * a settings `PostToolUse` hook's `tool_input`.
 */
export type ToolOutputReview = (
  namespaced: string,
  toolCallId: string | undefined,
  output: unknown,
  isError: boolean,
  input?: unknown
) => unknown

/** The send-spec fields the adapter reads, beyond what the permission gate reads. */
export interface AiSdkToolSendOptions extends PermissionSendOptions {
  contentSafety?: { injectionProtection: boolean }
  toolSurface?: unknown
  allowedTools?: unknown
  disallowedTools?: unknown
  toolExecutionTimeoutMs?: unknown
  builtinTools?: Readonly<Record<string, boolean | undefined>> | null
  model?: string
  provider?: string
  /** Layered session runtime env (`ProjectEnv < Character < Session`, F13/F14). */
  env?: Readonly<Record<string, string | undefined>>
  planTools?: unknown
  bashMaxTimeoutMs?: unknown
  contextPruneEnabled?: unknown
  alwaysLoadTools?: unknown
  turnId?: string
  /** Snapshot files before a mutating call runs (see `file-checkpoint.ts`). */
  fileCheckpointFrames?: boolean
  additionalDirectories?: unknown
  execution?: {
    composition?: { toolPresentation?: string }
    identity?: { attemptId?: string }
  }
}

const pruneContextShape = {
  action: z.enum(["inspect", "prune"]),
  top_n: z.number().int().min(1).max(30).optional(),
  targets: z
    .array(
      z.object({
        id: z.string().min(1),
        summary: z.string().trim().min(1).max(1200),
      })
    )
    .min(1)
    .max(30)
    .optional(),
}

type PruneContext = (input: ToolArgs<typeof pruneContextShape>) => string | Promise<string>

function createPruneContextTool(pruneContext: PruneContext) {
  return builtinTool(
    "prune_context",
    "Inspect large context entries or prune them using targets with the inspected id and a concise summary. Only the model's view changes. Preserve key facts and file paths.",
    pruneContextShape,
    async (input, extra) => {
      extra?.signal?.throwIfAborted()
      if (input.action === "prune" && !input.targets) return toolError("prune requires targets")
      if (!hasNoLeakingPiiDeep(input)) return toolError("Context summary blocked by the PII gate")
      return toolText(await pruneContext(input))
    }
  )
}

// Per-tool execution deadline for READ-ONLY built-ins on the ai-sdk path. The
// constant, the read-only gate, and the recoverable message all live in
// `../middleware/read-only-timeout.ts` so this channel and the Anthropic
// channel (`sdk-mcp.ts`) never drift. Here we bound the handler at
// EXECUTE time and REJECT on timeout so the AI SDK surfaces a `tool-error`; the
// Anthropic side wraps at registration time and returns an `isError` result.
// Exec tools (bash / shell / process / git-run) self-bound and are excluded.
// `0` disables it.

/**
 * Run a built-in tool handler under an optional execution deadline. Only
 * read-only tools are bounded (see {@link DEFAULT_BUILTIN_TOOL_TIMEOUT_MS});
 * everything else runs unbounded exactly as before. On timeout we reject so the
 * AI SDK surfaces a tool error and the handler receives cancellation. The gate runs BEFORE
 * this, so a slow human approval is never counted against the budget.
 *
 * `effective` is the gated/validated args; a `timeoutMs` of 0 / non-finite means
 * no net. `signal` is the step's abort signal, forwarded as `extra.signal` so a
 * handler can actually stop work on a user interrupt — `core-files/rg.ts` and
 * `ast-grep/run.ts` both accept one and, until now, no caller ever supplied
 * it, so an interrupt abandoned the promise while the child process kept
 * running.
 */
function runBuiltinHandler(
  def: Pick<ToolDefinition, "name" | "handler">,
  effective: unknown,
  timeoutMs: number,
  signal?: AbortSignal,
  toolCallId?: string
): Promise<unknown> {
  return runWithReadDeadline(
    def,
    effective,
    { signal, toolCallId },
    READ_ONLY_TOOL_NAMES.has(def.name) ? timeoutMs : 0
  )
}

/**
 * Apply the PostToolUse review (renderer round-trip) to a tool's EXECUTE-layer
 * output — this is the only layer where a rewrite actually reaches the model:
 * streamText persists the execute return into the conversation, so a rewrite
 * applied later (e.g. on the fullStream tool-result event) is display-only.
 * `review` returns the updated output, or undefined/null to pass through.
 */
async function applyOutputReview(
  review: ToolOutputReview | undefined,
  namespaced: string,
  toolCallId: string | undefined,
  output: unknown,
  isError: boolean,
  input: unknown
): Promise<unknown> {
  if (typeof review !== "function") return output
  try {
    const updated = await review(namespaced, toolCallId, output, isError, input)
    return updated === undefined || updated === null ? output : updated
  } catch {
    return output // fail-open: a broken reviewer never loses a tool result
  }
}

function validatedToolInput(name: string, schema: unknown, input: unknown): unknown {
  const parsed = parseToolArgs(schema, input)
  if (!parsed.ok) throw new Error(`invalid arguments for "${name}": ${parsed.message}`)
  return parsed.value
}

/**
 * Convert one built-in `SdkMcpToolDefinition` into an AI SDK tool. The built-in
 * handler returns an MCP `CallToolResult`; we flatten it to text and re-throw on
 * `isError` so the AI SDK surfaces a `tool-error` (which the model can recover
 * from across steps). Execution is gated through `gate` when supplied.
 */
function builtinDefToAiSdkTool(
  def: ToolDefinition,
  gate: ToolPermissionGate | null | undefined,
  timeoutMs: number,
  reviewToolOutput?: ToolOutputReview,
  injectionProtection = true,
  preserveMcpResult = false,
  workerToolAdmission?: WorkerToolAdmission
): AiSdkTool {
  const namespaced = `mcp__${SERVER_NAME}__${def.name}`
  return tool({
    description: def.description ?? "",
    inputSchema: z.object((def.inputSchema ?? {}) as z.ZodRawShape),
    execute: async (args: unknown, options) => {
      const parsed = validatedToolInput(def.name, def.inputSchema, args)
      const effective = gate
        ? await gate(namespaced, parsed, options?.abortSignal, (input) =>
            validatedToolInput(def.name, def.inputSchema, input)
          )
        : parsed
      const validated = validatedToolInput(def.name, def.inputSchema, effective)
      if (workerToolAdmission) {
        await workerToolAdmission.admit(namespaced, options?.toolCallId)
        workerToolAdmission.assertAllowed()
      }
      let result: unknown
      try {
        result = await runBuiltinHandler(
          def,
          validated,
          timeoutMs,
          options?.abortSignal,
          options?.toolCallId
        )
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const reviewed = await applyOutputReview(
          reviewToolOutput,
          namespaced,
          options?.toolCallId,
          msg,
          true,
          effective
        )
        const safe = String(assertModelSafeToolOutput(reviewed, injectionProtection))
        throw reviewed === msg && safe === msg ? err : new Error(safe)
      }
      if (result && (result as { isError?: unknown }).isError) {
        const msg = callToolResultToText(result) || `${def.name} failed`
        const reviewed = await applyOutputReview(
          reviewToolOutput,
          namespaced,
          options?.toolCallId,
          msg,
          true,
          effective
        )
        const safe = String(assertModelSafeToolOutput(reviewed, injectionProtection))
        // A nested `run_code` call keeps the reviewed error as an envelope with
        // its `cognia/failure` kind, the shape the Claude SDK rail produces, so
        // the broker gives the program the same failure on either rail.
        if (preserveMcpResult) {
          return {
            ...(result as Record<string, unknown>),
            content: [{ type: "text", text: safe }],
          }
        }
        throw new Error(safe)
      }
      // Structured content passes through as the raw MCP object for
      // toModelOutput; text-only results keep the established flattening.
      const out =
        preserveMcpResult || hasRichContentBlock(result) ? result : callToolResultToText(result)
      const reviewed = await applyOutputReview(
        reviewToolOutput,
        namespaced,
        options?.toolCallId,
        out,
        false,
        effective
      )
      return assertModelSafeToolOutput(reviewed, injectionProtection)
    },
    toModelOutput: builtinToModelOutput,
  })
}

// The pinned first-party sandbox speaks whole seconds and has a 600 s Host
// ceiling, independent of the native Bash ceiling. Never extend its manifest.
function sandboxToolSurface(
  manifest: PluginToolManifestEntry,
  policy: BashPolicy | undefined,
  viewOnly: boolean
) {
  if (manifest.pluginId !== SANDBOXED_TOOLS_PLUGIN_ID) return { manifest }
  const schema = manifest.jsonSchema as
    { properties?: Record<string, Record<string, unknown>> } | undefined
  const properties = schema?.properties ?? {}
  if (viewOnly && manifest.name === "sandbox_text_editor") {
    const { path, viewRange, readable, timeoutSeconds } = properties
    return {
      manifest: {
        ...manifest,
        description: "Read a sandbox file with command view. Optionally select a line range.",
        jsonSchema: {
          ...schema,
          type: "object",
          required: ["command", "path"],
          additionalProperties: false,
          properties: {
            command: { type: "string", enum: ["view"] },
            path: path ?? { type: "string" },
            ...(viewRange ? { viewRange } : {}),
            ...(readable ? { readable } : {}),
            ...(timeoutSeconds ? { timeoutSeconds } : {}),
          },
        },
      },
    }
  }
  if (!policy || manifest.name !== "sandbox_bash") return { manifest }
  const timeout = properties.timeoutSeconds
  const maxSeconds = Math.floor(
    Math.min(
      600,
      typeof timeout?.maximum === "number" ? timeout.maximum : Infinity,
      typeof manifest.timeoutMs === "number" && manifest.timeoutMs > 0
        ? manifest.timeoutMs / 1000
        : Infinity,
      policy.maxTimeoutMs / 1000
    )
  )
  const defaultSeconds = Math.min(300, maxSeconds)
  const description = `Timeout in seconds (default ${defaultSeconds}, maximum ${maxSeconds}), subject to the remaining run deadline.`
  return {
    defaultSeconds,
    manifest: {
      ...manifest,
      description: `Run a command in the bound sandbox. Network is off by default. ${description}`,
      jsonSchema: {
        ...schema,
        properties: {
          ...properties,
          timeoutSeconds: {
            ...timeout,
            type: "integer",
            minimum: 1,
            maximum: maxSeconds,
            description,
          },
        },
      },
    },
  }
}

/**
 * Convert a plugin tool manifest entry into an AI SDK tool whose `execute`
 * round-trips through the renderer over stdio: it emits `plugin_tool_exec` and
 * awaits a `plugin_tool_response` resolved via `pendingPluginToolCalls` (the
 * same Map claude-host populates for the Anthropic path). Execution is gated.
 */
function pluginToolToAiSdkTool(
  original: PluginToolManifestEntry,
  context: {
    emit: (frame: Record<string, unknown>) => void
    sessionId: string
    pendingPluginToolCalls: PendingPluginToolCalls
    gate: ToolPermissionGate | null | undefined
    reviewToolOutput?: ToolOutputReview | undefined
    injectionProtection?: boolean
    remoteExecutionContext?: unknown
    sandboxRuntimeRef?: unknown
    bashPolicy?: BashPolicy | undefined
    viewOnly?: boolean
    /**
     * The turn and attempt the call belongs to, read when the call runs: a
     * retained loop builds its tools once and serves several turns.
     */
    turnIdentity?: (() => TurnIdentity) | undefined
    workerToolAdmission?: WorkerToolAdmission | undefined
  }
): AiSdkTool {
  const {
    emit,
    sessionId,
    pendingPluginToolCalls,
    gate,
    reviewToolOutput,
    sandboxRuntimeRef,
    injectionProtection = true,
  } = context
  assertSafeToolDefinitions([original], injectionProtection)
  const { manifest, defaultSeconds } = sandboxToolSurface(
    original,
    context.bashPolicy,
    context.viewOnly === true
  )
  const namespaced = `mcp__${PLUGIN_TOOLS_SERVER_NAME}__${manifest.name}`
  const validator = jsonSchemaPropToZod(manifest.jsonSchema ?? { type: "object" }, true)
  return tool({
    description: manifest.description ?? "",
    inputSchema: jsonSchema(
      (manifest.jsonSchema ?? { type: "object", properties: {} }) as Parameters<
        typeof jsonSchema
      >[0],
      {
        validate: async (value) => {
          const parsed = validator.safeParse(value)
          return parsed.success
            ? { success: true, value: parsed.data }
            : {
                success: false,
                error: new Error(
                  `invalid arguments for "${manifest.name}": ${parsed.error.message}`
                ),
              }
        },
      }
    ),
    execute: async (args: unknown, options) => {
      const remoteExecutionContext = context.remoteExecutionContext
      const parsed = validatedToolInput(manifest.name, validator, args)
      const effective = gate
        ? await gate(namespaced, parsed, options?.abortSignal, (input) =>
            validatedToolInput(manifest.name, validator, input)
          )
        : parsed
      const validated = validatedToolInput(manifest.name, validator, effective)
      const toolUseId = options?.toolCallId || randomUUID()
      if (context.workerToolAdmission) {
        await context.workerToolAdmission.admit(namespaced, toolUseId)
        context.workerToolAdmission.assertAllowed()
      }
      // Preserve the manifest's lifecycle contract on the AI SDK rail just as
      // buildPluginToolsServer does on the Anthropic rail. In particular,
      // dispatch_agent/ask_user declare `timeoutMs: 0`: the child run or human
      // interaction owns its own bounds, so the generic 120s relay timeout must
      // not sever a still-live round-trip while the renderer keeps working.
      let timeoutMs = typeof manifest.timeoutMs === "number" ? manifest.timeoutMs : undefined
      let dispatched = validated
      if (defaultSeconds !== undefined) {
        const deadline = context.bashPolicy?.deadlineAt?.()
        const remaining = deadline === undefined ? Infinity : deadline - Date.now()
        if (!(remaining >= 1000)) throw new Error("Insufficient run deadline for sandbox execution")
        const input = validated as { timeoutSeconds?: number }
        const timeoutSeconds = Math.min(
          input.timeoutSeconds ?? defaultSeconds,
          Math.floor(remaining / 1000)
        )
        dispatched = { ...input, timeoutSeconds }
        timeoutMs = Math.min(timeoutMs && timeoutMs > 0 ? timeoutMs : 600_000, remaining)
      }
      const response = await relayPluginCall(
        {
          emit,
          sessionId,
          pendingPluginToolCalls,
          remoteExecutionContext,
          sandboxRuntimeRef,
          identity: context.turnIdentity ?? (() => ({})),
        },
        {
          toolUseId,
          name: manifest.name,
          args: dispatched,
          timeoutMs,
          runsOnHost: manifest.runsOnHost === true,
        },
        options?.abortSignal
      )
      const payload = response ? response.result : null
      const mcpError =
        payload &&
        typeof payload === "object" &&
        Array.isArray((payload as { content?: unknown }).content) &&
        (payload as { isError?: unknown }).isError === true
      if (response?.error || mcpError) {
        const msg = response?.error
          ? String(response.error)
          : callToolResultToText(payload) || `${manifest.name} failed`
        const reviewed = await applyOutputReview(
          reviewToolOutput,
          namespaced,
          options?.toolCallId,
          msg,
          true,
          effective
        )
        const safe = assertModelSafeToolOutput(reviewed, injectionProtection)
        throw new Error(String(safe))
      }
      // A plugin that already speaks MCP passes its content blocks straight
      // through for `builtinToModelOutput` to map — the same treatment built-in
      // tools get above. Without this a plugin can only ever return text, so an
      // media result reaches the model (and the chat) as base64 gibberish.
      const out = hasRichContentBlock(payload)
        ? payload
        : typeof payload === "string"
          ? payload
          : JSON.stringify(payload ?? null)
      const reviewed = await applyOutputReview(
        reviewToolOutput,
        namespaced,
        options?.toolCallId,
        out,
        false,
        effective
      )
      return assertModelSafeToolOutput(reviewed, injectionProtection)
    },
    toModelOutput: builtinToModelOutput,
  })
}

/**
 * Build the AI SDK `tools` map for a turn: built-in tools gated by enabled
 * categories (`sendOptions.builtinTools`) plus any renderer-proxied plugin
 * tools (`sendOptions.pluginTools`). Returns `{}` when nothing is available, so
 * the dispatcher can omit the `tools` option entirely.
 */
export function buildAiSdkTools({
  sendOptions,
  emit,
  sessionId: executorId,
  delivery,
  bashSpillStore,
  processSignal,
  groupProofSupported,
  pendingApprovals,
  pendingPluginToolCalls,
  lspResolver,
  codeGraphResolver,
  readTracker,
  bgShells,
  hostRpc,
  taskStore,
  doomGuard: providedDoomGuard,
  reviewToolOutput,
  verificationBudget,
  workerToolAdmission,
  lifecycleHooks,
  turnIdentity,
  deadlineAt,
  pruneContext,
}: {
  sendOptions: AiSdkToolSendOptions
  emit: (frame: Record<string, unknown>) => void
  sessionId: string
  delivery?: BackgroundDelivery | undefined
  bashSpillStore?: BashSpillStore | undefined
  processSignal?: AbortSignal | undefined
  groupProofSupported?: boolean | undefined
  pendingApprovals?: Map<string, PendingApproval> | undefined
  pendingPluginToolCalls?: PendingPluginToolCalls | undefined
  lspResolver?: LazyLspResolver | null | undefined
  codeGraphResolver?: SessionCodeIndex | null | undefined
  readTracker?: ReadTracker | null | undefined
  bgShells?: SessionBgShellRegistry | null | undefined
  hostRpc?: HostRpcCaller | null | undefined
  taskStore?: SessionTaskStore | undefined
  /** A caller-owned guard, so the session can reset it per turn. */
  doomGuard?: DoomLoopGuard | undefined
  reviewToolOutput?: ToolOutputReview | undefined
  verificationBudget?: VerificationBudget | undefined
  workerToolAdmission?: WorkerToolAdmission | undefined
  /** The session's settings.json `PreToolUse` hooks, run by the permission gate. */
  lifecycleHooks?: Pick<ToolLifecycleHooks, "preToolUse"> | null | undefined
  /**
   * The current turn's id and attempt, for a caller that builds the tools once
   * and keeps them across turns. Without it they are read from `sendOptions`.
   */
  turnIdentity?: (() => TurnIdentity) | undefined
  /** Read at execution, since a retained loop can cross turns and approval waits. */
  deadlineAt?: (() => number | undefined) | undefined
  pruneContext?: PruneContext | undefined
}): Record<string, AiSdkTool> {
  // An empty `allowedTools` array means "no filtering" on this path. Honor the
  // explicit runtime-wide deny-all contract before collecting any built-in or
  // plugin definitions so Support sessions cannot inherit a tool accidentally.
  if (sendOptions.toolSurface === "none") return {}

  // ToolSession owns processes by executor. Host frames (approval, checkpoint,
  // plan and plugin calls) must route to the conversation that owns the turn.
  const sessionId = delivery?.sessionId ?? executorId
  const tools: Record<string, AiSdkTool> = {}
  // Accept a caller-owned guard so the session can `reset()` it per turn (the
  // guard counts identical-call repetition WITHIN a turn — matching the
  // Anthropic path, which gets a fresh guard per `query()`). Falls back to an
  // owned guard for callers/tests that don't pass one.
  const doomGuard = providedDoomGuard ?? createDoomLoopGuard()
  const permissionGate = createToolPermissionGate({
    emit,
    sessionId,
    pendingApprovals,
    sendOptions,
    doomGuard,
    hostRpc,
    lifecycleHooks,
  })
  // A host that rewinds files gets the original bytes of every target after
  // the gate allows a call and before the tool runs; earlier would snapshot
  // calls that are then denied, later would race the write.
  const reportPreMutation =
    sendOptions.fileCheckpointFrames === true
      ? createPreMutationReporter({
          emit: (frame) => emit({ ...frame }),
          sessionId,
          cwd: sendOptions.cwd,
          workspaceRoots: [
            ...(sendOptions.cwd ? [sendOptions.cwd] : []),
            ...(Array.isArray(sendOptions.additionalDirectories)
              ? sendOptions.additionalDirectories.filter(
                  (dir): dir is string => typeof dir === "string" && dir.length > 0
                )
              : []),
          ],
        })
      : null
  const gate: ToolPermissionGate = reportPreMutation
    ? async (toolName, input, signal, validateInput) => {
        const effective = await permissionGate(toolName, input, signal, validateInput)
        reportPreMutation(toolName, effective)
        return effective
      }
    : permissionGate

  // Deny-list enforcement. The Anthropic path delegates allowed/disallowed
  // tool filtering to the agent SDK; `streamText` has no such concept, so the
  // bridge must honour `disallowedTools` itself — restricted mode (untrusted
  // workspace) and the IM-channel blacklist both arrive through it. Entries
  // may be bare (`bash`) or namespaced (`mcp__cognia-tools__bash`).
  const disallowed = new Set<unknown>(
    Array.isArray(sendOptions.disallowedTools) ? sendOptions.disallowedTools : []
  )

  // Allow-list enforcement (parity with the Anthropic path, where the agent
  // SDK applies `allowedTools` itself). When a character / skill / mode scopes
  // the tool palette, the AI-SDK path must honour it too — previously the
  // whitelist was built by `resolveSendOptions` but never consulted here, so a
  // restricted character silently kept its full tool set on non-Anthropic
  // providers. Deny (`disallowedTools`, checked separately) still wins.
  const allowSet =
    Array.isArray(sendOptions.allowedTools) && sendOptions.allowedTools.length > 0
      ? new Set<string>(sendOptions.allowedTools as string[])
      : null

  // Per-tool execution deadline for read-only built-ins (see
  // `DEFAULT_BUILTIN_TOOL_TIMEOUT_MS`). Honour an explicit override (incl. `0` to
  // disable); fall back to the default safety net otherwise.
  const builtinToolTimeoutMs =
    typeof sendOptions.toolExecutionTimeoutMs === "number"
      ? sendOptions.toolExecutionTimeoutMs
      : DEFAULT_BUILTIN_TOOL_TIMEOUT_MS

  const minimal = sendOptions.engineMode === "minimal"
  const direct = minimal || sendOptions.engineMode === "enhanced"
  const plan = sendOptions.permissionMode === "plan"
  const sandboxView = hasBoundSandboxTool(sendOptions, "sandbox_text_editor")
  const pins = new Set(
    Array.isArray(sendOptions.alwaysLoadTools) ? sendOptions.alwaysLoadTools : []
  )
  const isToolAllowed = (name: string, server = SERVER_NAME) => {
    if (!passesToolLists(name, server, allowSet, disallowed)) return false
    if (!direct) return true
    if (plan && !isAiSdkPlanTool(qualifiedToolName(server, name), sandboxView)) return false
    if (server === SERVER_NAME) {
      if (name === EXIT_PLAN_TOOL_NAME) return plan
      // Only TodoWrite is offered by default. Preserve explicit task grants.
      if (
        !allowSet &&
        SESSION_TASK_TOOL_NAMES.includes(name) &&
        !pins.has(name) &&
        !pins.has(qualifiedToolName(server, name))
      )
        return false
    }
    return true
  }
  const bashVisible = () => isToolAllowed("bash")
  const configured = sendOptions.bashMaxTimeoutMs
  const maxTimeoutMs =
    typeof configured === "number" && Number.isFinite(configured)
      ? Math.max(1_000, Math.min(Math.floor(configured), 86_400_000))
      : minimal
        ? 3_600_000
        : MAX_TIMEOUT_MS
  const bashPolicy: BashPolicy = {
    deadlineAt,
    maxTimeoutMs,
    hasBashOutput: !minimal && isToolAllowed("bash_output"),
    hasKillShell: !direct && isToolAllowed("kill_shell"),
    hasTerminalRepl:
      !direct &&
      sendOptions.builtinTools?.terminalRepl === true &&
      isToolAllowed("terminal_repl_spawn"),
  }

  const definitions = collectCogniaToolDefs({
    bashPolicy,
    ...(bashVisible() && verificationBudget
      ? {
          verificationBudget,
          authorizeVerificationCommand: async (input: unknown, signal?: AbortSignal) => {
            if (!bashVisible()) throw new Error("Bash is not allowed in this tool surface")
            const approved = await gate(`mcp__${SERVER_NAME}__bash`, input, signal)
            // Each batch command runs `bash.handler` directly after its own
            // approval wait, so admission follows that wait (ADR-0244 WP2b).
            if (workerToolAdmission) {
              await workerToolAdmission.admit(`mcp__${SERVER_NAME}__bash`)
              workerToolAdmission.assertAllowed()
            }
            return approved
          },
          // The batch awaits again between this approval and the spawn, so the
          // synchronous final check runs at the spawn itself.
          ...(workerToolAdmission
            ? { beforeVerificationCommand: () => workerToolAdmission.assertAllowed() }
            : {}),
        }
      : {}),
    enabled: sendOptions.builtinTools,
    isToolAllowed,
    isToolDenied: (name) => !passesToolLists(name, SERVER_NAME, null, disallowed),
    emit,
    authorizeTool: (name, input, extra, validateInput) =>
      gate(name, input, extra?.signal, validateInput),
    executeTool: async (def, input, extra) => {
      const nested = builtinDefToAiSdkTool(
        def,
        undefined,
        builtinToolTimeoutMs,
        reviewToolOutput,
        sendOptions.contentSafety?.injectionProtection,
        true,
        workerToolAdmission
      )
      return nested.execute!(input, {
        // `run_code` names each nested call after itself, so this call's
        // admission and output review carry the same id as its trace.
        toolCallId: extra?.toolCallId ?? randomUUID(),
        messages: [],
        abortSignal: extra?.signal,
        context: {},
      })
    },
    // The send spec carries the whole launch policy, a ProcessSandboxScope.
    builtinProcessSandbox: (sendOptions.builtinProcessSandbox ?? undefined) as
      ProcessSandboxScope | undefined,
    ...(sendOptions.env && typeof sendOptions.env === "object"
      ? {
          sessionEnv: Object.fromEntries(
            Object.entries(sendOptions.env).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string"
            )
          ),
        }
      : {}),
    lspResolver,
    codeGraphResolver,
    readTracker,
    cwd: sendOptions.cwd,
    dispatchPath: "ai-sdk",
    bgShells,
    hostRpc,
    sessionId: executorId,
    delivery,
    bashSpillStore,
    processSignal,
    groupProofSupported,
    taskStore,
    model: sendOptions.model,
    provider: sendOptions.provider,
    // ADR-0117: the frozen composition decides which tool surface the model
    // sees. Read from the send spec rather than re-derived here, so renderer
    // and sidecar cannot disagree about what this turn is.
    toolPresentation: sendOptions.execution?.composition?.toolPresentation,
    // Direct AI SDK turns opt into authoring. Older clients retain their default.
    planTools: direct ? sendOptions.planTools === true : sendOptions.planTools !== false,
    planRelay: pendingPluginToolCalls
      ? createPlanRelay({
          sessionId,
          emit,
          pendingPluginToolCalls,
          identity:
            turnIdentity ??
            (() => ({
              turnId: sendOptions.turnId,
              attemptId: sendOptions.execution?.identity?.attemptId,
            })),
          remoteExecutionContext: sendOptions.remoteExecutionContext,
          sandboxRuntimeRef: sendOptions.sandboxRuntimeRef,
        })
      : undefined,
  })
  if (sendOptions.contextPruneEnabled === true && pruneContext && isToolAllowed("prune_context")) {
    definitions.push(createPruneContextTool(pruneContext))
  }
  for (const def of definitions) {
    // The registry already applied the allow and deny lists (and admitted the
    // Code entry by its own rule); filtering again here dropped `run_code`.
    if (!def || !def.name) continue
    tools[def.name] = markAiSdkToolSource(
      builtinDefToAiSdkTool(
        def,
        gate,
        builtinToolTimeoutMs,
        reviewToolOutput,
        sendOptions.contentSafety?.injectionProtection,
        false,
        workerToolAdmission
      ),
      {
        serverName: SERVER_NAME,
        alwaysLoad: def.alwaysLoad === true,
        searchHint: def.searchHint,
      }
    )
    toolPolicyNames.set(tools[def.name]!, `mcp__${SERVER_NAME}__${def.name}`)
    if (minimal && pins.has(def.name)) compactFirstPartySchema(tools[def.name]!)
  }

  if (Array.isArray(sendOptions.pluginTools) && pendingPluginToolCalls) {
    for (const manifest of sendOptions.pluginTools as (PluginToolManifestEntry | null)[]) {
      if (!manifest || !manifest.name) continue
      // A module or a plugin cannot replace an already registered native
      // definition. The model schema and the executable must have one owner.
      if (Object.hasOwn(tools, manifest.name)) continue
      if (!isToolAllowed(manifest.name, PLUGIN_TOOLS_SERVER_NAME)) continue
      if (direct && manifest.name === "prune_context") continue
      if (
        minimal &&
        SANDBOX_EXECUTED_TOOL_NAMES.has(manifest.name) &&
        !hasBoundSandboxTool(sendOptions, manifest.name)
      )
        continue
      tools[manifest.name] = markAiSdkToolSource(
        pluginToolToAiSdkTool(manifest, {
          emit,
          sessionId,
          pendingPluginToolCalls,
          gate,
          workerToolAdmission,
          bashPolicy,
          viewOnly: sandboxView,
          reviewToolOutput,
          injectionProtection: sendOptions.contentSafety?.injectionProtection,
          get remoteExecutionContext() {
            return sendOptions.remoteExecutionContext
          },
          get sandboxRuntimeRef() {
            return sendOptions.sandboxRuntimeRef
          },
          turnIdentity:
            turnIdentity ??
            (() => ({
              turnId: sendOptions.turnId,
              attemptId: sendOptions.execution?.identity?.attemptId,
            })),
        }),
        {
          serverName: PLUGIN_TOOLS_SERVER_NAME,
          alwaysLoad: CORE_ALWAYS_LOAD_HOST_TOOLS.has(manifest.name),
          readOnly:
            manifest.access === "write" || manifest.requiresApproval === true
              ? false
              : manifest.access === "read"
                ? true
                : undefined,
        }
      )
      toolPolicyNames.set(
        tools[manifest.name]!,
        `mcp__${PLUGIN_TOOLS_SERVER_NAME}__${manifest.name}`
      )
      if (
        minimal &&
        pins.has(manifest.name) &&
        (manifest.pluginId === "cognia-ask-user" || manifest.pluginId === SANDBOXED_TOOLS_PLUGIN_ID)
      ) {
        compactFirstPartySchema(tools[manifest.name]!)
      }
    }
  }

  // Rebuild in sorted-key order so the tools map serializes identically
  // across turns/sessions — built-in registry and pluginTools arrive in
  // registration order, and an unstable order silently breaks provider
  // prompt-cache prefix matching.
  const sorted: Record<string, AiSdkTool> = {}
  for (const name of Object.keys(tools).sort()) sorted[name] = tools[name]!
  return sorted
}

export const __testing__ = {
  builtinDefToAiSdkTool,
  pluginToolToAiSdkTool,
  applyOutputReview,
  runBuiltinHandler,
  assertModelSafeToolOutput,
  DEFAULT_BUILTIN_TOOL_TIMEOUT_MS,
}
