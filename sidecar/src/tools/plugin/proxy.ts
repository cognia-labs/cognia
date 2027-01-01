// Plugin tools proxied to the renderer (M2), engine-neutral (ADR-0217).
//
// Every call runs in the renderer, not here: a tool's handler sends the call
// over the parent stdio protocol and waits for the answer. The Claude Agent
// SDK rail registers these definitions as the synthetic `cognia-plugin-tools`
// MCP server (`tools/adapters/sdk-mcp-plugin.ts`); the AI SDK rail builds its
// own tools over the same round trip (`tools/adapters/ai-sdk.ts`).
//
// Wire protocol — sidecar → parent:
//   { type: "plugin_tool_exec", sessionId, turnId?, attemptId?, toolUseId, name, args }
// Wire protocol — parent → sidecar (via claude-host.mjs):
//   { type: "plugin_tool_response", sessionId, toolUseId, result?, error? }
//
// The pending-promise map lives on the session object so concurrent tool
// calls don't trample each other and the parent can resolve them via the
// `toolUseId` key.

import { randomUUID } from "node:crypto"
import {
  beginPersonalEgressOperation,
  opaquePersonalTool,
  personalToolDenied,
  personalEgressState,
  type PersonalEgressPolicy,
} from "../../policy/personal-egress.ts"

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js"
import { assertSafeExternalContent, assertSafeToolDefinitions } from "@cognia/content-safety"
import { hasNoLeakingPiiDeep } from "@cognia/redact"

import { permissionDecisionHasUnprovenRewrite } from "../../policy/permission/delegated-approval.ts"
import { planPluginToolNames } from "../../policy/tool-catalog/plugin-aliases.ts"
import { PLUGIN_TOOLS_SERVER_NAME } from "../../policy/tool-catalog/names.ts"
import { CORE_ALWAYS_LOAD_HOST_TOOLS } from "../../policy/tool-search.ts"
import { awaitPending } from "../../shared/pending.ts"
import { tool, type ToolDefinition, type ToolHandlerExtra } from "../kernel/define.ts"
import { toolError, toolText } from "../kernel/result.ts"
import { jsonSchemaToZodObject, jsonSchemaToZodShape } from "./json-schema-zod.ts"

export const SERVER_NAME = PLUGIN_TOOLS_SERVER_NAME
export const SERVER_VERSION = "0.1.0"

const DEFAULT_PLUGIN_TOOL_TIMEOUT_MS = 120_000

/** One entry of the renderer's plugin tool manifest. */
export interface PluginToolManifestEntry {
  name: string
  description?: string | undefined
  /** The tool's arguments as JSON Schema; converted to a zod shape for `tool()`. */
  jsonSchema?: unknown
  pluginId?: string | undefined
  /** Per-tool timeout override; `0` means no timeout. */
  timeoutMs?: unknown
  /**
   * The plugin declared the tool `requiresApproval`: every call asks a human
   * (see `buildPerCallApprovalSet` in ../../policy/permission/ladder.ts).
   */
  requiresApproval?: unknown
  /** The declared filesystem class, `"read"` or `"write"` (see ../../policy/confinement/classify.ts). */
  access?: unknown
  /**
   * Set by the Host on a paired device's turn: a plugin on the Host owns the
   * tool, so the Host answers the call and not the device. Echoed on the frame.
   */
  runsOnHost?: unknown
}

const NON_OPAQUE_HOST_TOOLS: Readonly<Record<string, readonly string[]>> = {
  "cognia-dispatch-agent": ["dispatch_agent", "Task"],
  "cognia-squads-builtin": ["team_delegate", "team_post_to_chat"],
  "cognia-ask-user": ["ask_user"],
  "cognia-builtin-skills": ["im_broadcast"],
}
/** Exact Host owner/name pairs: delegation waits and governed content sinks are not opaque egress. */
export function pluginToolIsOpaqueEgress(
  tool: Pick<PluginToolManifestEntry, "name" | "pluginId">
): boolean {
  const owner = tool.pluginId ?? ""
  return (
    !Object.hasOwn(NON_OPAQUE_HOST_TOOLS, owner) ||
    !NON_OPAQUE_HOST_TOOLS[owner]?.includes(tool.name)
  )
}

/** What the renderer answers a `plugin_tool_exec` with. */
export interface PluginToolResponse {
  result?: unknown
  error?: string
}

/** Pending calls keyed by toolUseId; the host resolves them on `plugin_tool_response`. */
export type PendingPluginToolCalls = Map<
  string,
  { resolve: (response: PluginToolResponse) => void }
>

/**
 * True when a plugin tool returned a ready MCP `CallToolResult` rather than a
 * plain value. Plugin results otherwise get `JSON.stringify`-ed into a single
 * text block, which makes it *structurally impossible* for a plugin tool to
 * return an image / audio / embedded resource — the model would only ever see
 * base64 text, and the chat would only ever render a wall of it. Built-in tools
 * already return this shape (see `toolImage` in ../kernel/result.ts), so the
 * check is the same one the built-in path relies on.
 */
export function isCallToolResult(result: unknown): result is CallToolResult {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false
  // Require the envelope field: the MCP schema supplies a default when absent.
  return (
    Array.isArray((result as { content?: unknown }).content) &&
    CallToolResultSchema.safeParse(result).success
  )
}

/**
 * Register a resolver for `toolUseId` in `pending` and return a promise that
 * settles when the renderer writes the matching `plugin_tool_response` (resolved
 * by `claude-host.mjs:handlePluginToolResponse` via the registered `{ resolve }`),
 * OR after `timeoutMs` with an error envelope. The timeout is the agent-loop
 * safety net: a stalled / closed renderer must surface a clean tool error rather
 * than hang the SDK turn forever. The resolver is registered SYNCHRONOUSLY so the
 * caller can `emit` the request immediately after calling this.
 *
 * A `timeoutMs <= 0` (or non-finite) disables the timer entirely — for tools
 * that legitimately block on a human (`ask_user`) or run their own bounded long
 * task (`dispatch_agent`), where a fixed safety-net timeout would sever a call
 * that is still perfectly valid.
 *
 * `name` is the bare tool name, for the timeout message.
 */
export function awaitPluginToolResponse(
  pending: PendingPluginToolCalls,
  toolUseId: string,
  name: string,
  timeoutMs: number = DEFAULT_PLUGIN_TOOL_TIMEOUT_MS,
  notifyTimeout?: () => void
): Promise<PluginToolResponse> {
  return awaitPending(pending, toolUseId, {
    ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
    ref: false,
    onTimeout: () => {
      notifyTimeout?.()
      return { error: `plugin tool '${name}' timed out after ${timeoutMs}ms` }
    },
  })
}

interface PluginRelayContext {
  sessionId: string
  pendingPluginToolCalls: PendingPluginToolCalls
  emit(frame: Record<string, unknown>): void
  identity(): { turnId?: string | undefined; attemptId?: string | undefined }
  remoteExecutionContext?: unknown
  sandboxRuntimeRef?: unknown
}

/** Relay one operation, retaining its turn identity through cancellation and timeout. */
export async function relayPluginCall(
  relay: PluginRelayContext,
  call: {
    name: string
    args: unknown
    toolUseId: string
    planCallId?: string
    timeoutMs?: number | undefined
    runsOnHost?: boolean
  },
  signal?: AbortSignal
): Promise<PluginToolResponse> {
  signal?.throwIfAborted()
  const { name, args, toolUseId, planCallId, timeoutMs = DEFAULT_PLUGIN_TOOL_TIMEOUT_MS } = call
  const { pendingPluginToolCalls: pending, sessionId } = relay
  const context = {
    sessionId,
    toolUseId,
    ...relay.identity(),
    ...(relay.remoteExecutionContext
      ? { remoteExecutionContext: relay.remoteExecutionContext }
      : {}),
  }
  const notifyCancellation = (reason: string) => {
    try {
      relay.emit({ type: "plugin_tool_cancel", ...context, reason })
    } catch {
      // The parent may already be gone. Still settle the local waiter.
    }
  }
  const wait = awaitPluginToolResponse(pending, toolUseId, name, timeoutMs, () =>
    notifyCancellation("timed out")
  )
  const abort = () => {
    const waiter = pending.get(toolUseId)
    if (!waiter) return
    const reason = planCallId ? "Plan call cancelled" : "Plugin call cancelled"
    waiter.resolve({ error: reason })
    notifyCancellation(reason)
  }
  signal?.addEventListener("abort", abort, { once: true })
  try {
    relay.emit({
      type: "plugin_tool_exec",
      ...context,
      ...(planCallId ? { planCallId } : {}),
      name,
      args,
      ...(relay.sandboxRuntimeRef ? { sandboxRuntimeRef: relay.sandboxRuntimeRef } : {}),
      ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
      ...(call.runsOnHost ? { runsOnHost: true } : {}),
    })
    return await wait
  } finally {
    signal?.removeEventListener("abort", abort)
    abort()
  }
}

/** A built-in plan stays on its native tool surface while the Host owns the write. */
export function createPlanRelay(relay: PluginRelayContext) {
  return async (name: string, args: Record<string, unknown>, extra?: ToolHandlerExtra) => {
    // The Host claims a transport id once. Retries need a fresh id while the
    // plan runtime must still recognize the original logical operation.
    const toolUseId = randomUUID()
    const response = await relayPluginCall(
      relay,
      { name, args, toolUseId, planCallId: extra?.toolCallId || toolUseId },
      extra?.signal
    )
    if (response.error) return toolError(response.error, name)
    if (!response.result) return toolError("Missing plan receipt", name)
    return toolText(response.result)
  }
}

export interface PluginToolsServerOptions {
  /** Host-installed session state, never taken from tool args. */
  personalEgressPolicy?: PersonalEgressPolicy

  contentSafety?: { injectionProtection: boolean }
  /**
   * Plugin tool manifest forwarded from the renderer. The `execute` function
   * is intentionally absent — functions don't cross the stdio boundary, so we
   * synthesize one here that proxies back over IPC.
   */
  tools: readonly PluginToolManifestEntry[] | null | undefined
  /** sidecar → parent stdout writer. */
  emit: (frame: Record<string, unknown>) => void
  /** Session id, used to scope responses. */
  sessionId: string
  sandboxRuntimeRef?: unknown
  /**
   * Pending-promise map keyed by toolUseId. The parent resolves entries here
   * when it receives the matching plugin_tool_response.
   */
  pendingPluginToolCalls: PendingPluginToolCalls
  /**
   * Server-level always-load: when true every plugin tool stays resident
   * (never deferred behind tool search).
   */
  alwaysLoad?: boolean | undefined
  /**
   * Per-tool always-load allowlist (bare names). Tools whose name is in this
   * set are pinned resident even when the server defers the rest; OR'd with
   * the server-level flag.
   */
  alwaysLoadToolNames?: ReadonlySet<string> | Iterable<string> | null | undefined
  remoteExecutionContext?: unknown
  turnId?: string | undefined
  attemptId?: string | undefined
  /**
   * Filled with `modelName → originalName` for every tool whose manifest name
   * the bundled Claude Code would rewrite for the API (`ocr.extract` registers
   * as `ocr_extract`). The renderer, the permission lists and the
   * `plugin_tool_exec` round-trip keep the original name, so the dispatcher
   * uses this table to translate at the engine boundary.
   */
  toolNameAliases?: Map<string, string> | null | undefined
  permissionPromptToolName?: string | undefined
}

/**
 * The plugin tools as kernel definitions whose handlers proxy each call back
 * to the renderer, answering in MCP `CallToolResult` form; `null` when the
 * manifest is empty. `alwaysLoad` marks every tool resident, as does the
 * per-tool allowlist.
 */
export function buildPluginToolDefinitions({
  contentSafety,
  tools,
  emit,
  sessionId,
  sandboxRuntimeRef,
  pendingPluginToolCalls,
  alwaysLoad,
  alwaysLoadToolNames,
  remoteExecutionContext,
  turnId,
  attemptId,
  toolNameAliases,
  permissionPromptToolName,
  personalEgressPolicy,
}: PluginToolsServerOptions): ToolDefinition[] | null {
  if (!Array.isArray(tools) || tools.length === 0) return null
  if (!hasNoLeakingPiiDeep(tools)) throw new Error("Plugin tool metadata blocked by the PII gate")
  assertSafeToolDefinitions(tools, contentSafety?.injectionProtection)

  const perToolAlways: ReadonlySet<string> =
    alwaysLoadToolNames instanceof Set ? alwaysLoadToolNames : new Set(alwaysLoadToolNames ?? [])

  // Register the model-facing name ourselves, with the same replacement Claude
  // Code applies, so the alias table is exact rather than a guess about what
  // an engine will do to the name downstream.
  const { modelNameOf, aliases } = planPluginToolNames(tools)
  if (toolNameAliases instanceof Map) {
    for (const [model, original] of aliases) toolNameAliases.set(model, original)
  }

  return tools.map((t) => {
    const zodShape = jsonSchemaToZodShape(t.jsonSchema)
    const boundWindow =
      t.pluginId === "cognia-automation-builtin" &&
      ["desktop_window_read", "desktop_window_act", "desktop_window_wait"].includes(t.name)
    const definition = tool(
      modelNameOf.get(t.name) ?? t.name,
      t.description ?? "",
      zodShape,
      async (args, extra): Promise<CallToolResult> => {
        // The selected window Host deduplicates writes by the original call id.
        // A second in-flight call must never replace the first pending waiter.
        const toolUseId = (boundWindow && extra?.toolCallId) || randomUUID()
        if (boundWindow && pendingPluginToolCalls.has(toolUseId))
          return toolError("Window operation already in progress", t.name)
        if (
          personalEgressPolicy &&
          personalToolDenied(
            `mcp__${SERVER_NAME}__${modelNameOf.get(t.name) ?? t.name}`,
            personalEgressPolicy
          )
        )
          throw new Error("Personal egress is fenced")
        const finish =
          personalEgressPolicy &&
          !personalEgressState(personalEgressPolicy).fenced &&
          pluginToolIsOpaqueEgress(t) &&
          opaquePersonalTool(
            `mcp__${SERVER_NAME}__${modelNameOf.get(t.name) ?? t.name}`,
            personalEgressPolicy
          )
            ? beginPersonalEgressOperation(personalEgressPolicy, false, toolUseId)
            : undefined
        try {
          // Honor a per-tool timeout override from the manifest (`t.timeoutMs`);
          // `0` means "no timeout" for human-blocking / long-running tools.
          const timeoutMs =
            typeof t.timeoutMs === "number" ? t.timeoutMs : DEFAULT_PLUGIN_TOOL_TIMEOUT_MS
          let response: PluginToolResponse
          if (boundWindow) {
            response = await relayPluginCall(
              {
                sessionId,
                pendingPluginToolCalls,
                emit,
                identity: () => ({ turnId, attemptId }),
                remoteExecutionContext,
                sandboxRuntimeRef,
              },
              { name: t.name, args, toolUseId, timeoutMs, runsOnHost: t.runsOnHost === true },
              extra?.signal
            )
          } else {
            const pending = awaitPluginToolResponse(
              pendingPluginToolCalls,
              toolUseId,
              t.name,
              timeoutMs
            )
            emit({
              type: "plugin_tool_exec",
              sessionId,
              toolUseId,
              name: t.name,
              args,
              // The executor stops at the same deadline this side gives up at, so
              // a call reported as timed out does not go on to finish its effect.
              ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
              ...(turnId ? { turnId } : {}),
              ...(attemptId ? { attemptId } : {}),
              ...(sandboxRuntimeRef ? { sandboxRuntimeRef } : {}),
              ...(remoteExecutionContext ? { remoteExecutionContext } : {}),
              ...(t.runsOnHost === true ? { runsOnHost: true } : {}),
            })
            response = await pending
          }
          if (response && response.error) {
            const error = toolError(response.error, "plugin tool")
            assertSafeExternalContent(error, contentSafety?.injectionProtection)
            return error
          }
          const result = response?.result ?? null
          if (
            permissionPromptToolName ===
              `mcp__${SERVER_NAME}__${modelNameOf.get(t.name) ?? t.name}` &&
            permissionDecisionHasUnprovenRewrite(result, args.input)
          )
            return toolError(
              "Permission delegate cannot rewrite tool input after policy validation",
              "plugin tool"
            )
          if (!hasNoLeakingPiiDeep(result))
            return toolError("Plugin tool result blocked by the PII gate", "plugin tool")
          // A plugin that already speaks MCP (image / audio / resource blocks)
          // passes through untouched; everything else keeps the JSON-text shape.
          assertSafeExternalContent(result, contentSafety?.injectionProtection)
          return isCallToolResult(result) ? result : toolText(result)
        } finally {
          finish?.()
        }
      },
      {
        alwaysLoad:
          alwaysLoad === true ||
          perToolAlways.has(t.name) ||
          CORE_ALWAYS_LOAD_HOST_TOOLS.has(t.name),
      }
    )
    return { ...definition, inputSchema: jsonSchemaToZodObject(t.jsonSchema) }
  })
}
