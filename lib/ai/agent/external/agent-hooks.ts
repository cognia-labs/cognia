/**
 * External-agent hook bridge.
 *
 * External agents (claude-code / codex / opencode) are parsed entirely in TS —
 * the Rust `external_agent` module is a pure stdio pass-through — so this module
 * reaches the shared settings.json hook runtime (System B) through the
 * `run_agent_hook` Tauri command, and fires the in-process plugin hooks
 * (System A) directly. Every seam that receives an agent's permission request —
 * `executeStreaming`, `execute`, a session's out-of-band events and a direct
 * shell — runs {@link gateExternalAgentPermission} BEFORE the request reaches
 * anyone who could answer it, so nothing can approve what a `PreToolUse` hook
 * is about to deny.
 *
 * A missing bridge on web/mobile is a no-op. A failed bridge reports a
 * warning and blocks guard events required by managed settings.
 *
 * A shell that installed an external-agent host (the standalone CLI) answers
 * both systems itself through the host's hook plane (ADR-0217).
 */

import { invoke } from "@tauri-apps/api/core"
import { isTauri } from "@/lib/tauri"
import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"
import { createLogger } from "@cognia/logging"
import { hookToolKind } from "@cognia/hooks-kernel/tool-kind"
import { piiSafeHookDecision } from "@cognia/hooks-kernel/tool-feedback"
import { refineEntryEffect, type HookEntryAudit } from "@cognia/hooks-kernel/entry-audit"
import {
  HOOK_GUARD_EVENTS,
  hookEventEffect,
  hostBridgeHookEffects,
} from "@cognia/agent-contracts/hook-effects"
import { emitHookEntrySpans } from "@/lib/ai/agent/execution/hooks/entry-audit-span"
import type {
  ExternalAgentEvent,
  ExternalAgentPermissionRequestEvent,
} from "@cognia/plugin-contract/types/agent/external-agent"
import type { HookAgentKind } from "@/lib/ai/agent/execution/hooks/types"
import { resolveToolProvenance } from "@/lib/ai/agent/execution/hooks/tool-provenance"
import {
  getInstalledExternalAgentHost,
  type InstalledExternalAgentPluginHooks,
} from "./host/installed-host"

const log = createLogger("agent.external.hooks")

/** Mirror of the Rust `HookDecisionDto`. */
export interface AgentHookDecision {
  block?: string | null
  additionalContext?: string | null
  warnings: string[]
  /**
   * Each configured entry's record for this fire, its effect read by
   * what the caller does with the event ({@link fireAgentHook}).
   */
  audit?: HookEntryAudit[]
}

/**
 * What this bridge does with each event's decision (`hostBridgeHookEffects`):
 * an approval event reaches it only through the channel it gates, where a
 * block is the deny it sends; every other event it only reports.
 */
const HOST_BRIDGE_HOOKS = hostBridgeHookEffects({ toolEvents: true, toolGate: "every-call" })

/** What a caller does with one event's decision, in the capability table's effects. */
export type HookEventActs = (event: string) => readonly string[]

const hostBridgeActs: HookEventActs = (event) => hookEventEffect(HOST_BRIDGE_HOOKS, event).effects

/**
 * Read each entry's effect by what the caller does with the event, and land
 * the records on the trace. The records carry no hook output.
 */
function landEntryAudit(
  event: string,
  ctx: AgentHookContext,
  decision: AgentHookDecision,
  acts: HookEventActs
): AgentHookDecision {
  if (!decision.audit?.length) return decision
  const effects = acts(event)
  const audit = decision.audit.map((record) => refineEntryEffect(record, effects))
  emitHookEntrySpans(ctx.sessionId, "host", audit)
  return { ...decision, audit }
}

/**
 * The Rust runner's decision through the kernel's PII gate, before the
 * bridge logs it, shows it as a notice or acts on it: the Rust runner has no
 * redactor of its own. An installed host's plane returns it gated already.
 */
function piiSafeAgentDecision(decision: AgentHookDecision): AgentHookDecision {
  const safe = piiSafeHookDecision({
    warnings: decision.warnings ?? [],
    ...(decision.block ? { block: decision.block } : {}),
    ...(decision.additionalContext ? { additionalContext: decision.additionalContext } : {}),
  })!
  return {
    block: safe.block ?? null,
    additionalContext: safe.additionalContext ?? null,
    warnings: safe.warnings,
    // Ids, stages and kinds only: nothing a hook wrote.
    ...(Array.isArray(decision.audit) ? { audit: decision.audit } : {}),
  }
}

/** Context threaded through one external-agent execution for hook firing. */
export interface AgentHookContext {
  credentialContext?: import("@/lib/execution/personal-credential").PersonalCredentialContext
  agentId: string
  sessionId: string
  cwd?: string
  /** The Host's managed requirements at connection time, when preflight ran. */
  managedEvents?: readonly string[]
  /**
   * Which kind of agent this event came from. Required so every producer has to
   * answer it — a silently-defaulted identity is what made `agentId` dead
   * weight for so long (it was declared here but never sent to the runtime).
   * Reaches hooks as `agent_kind`, and backs the `HookGroup.agents` selector.
   */
  agentKind: HookAgentKind
  /**
   * Free-form identity within {@link agentKind} — a teammate id, a subagent
   * definition id, an external agent id. Reaches hooks as `agent_ref` and is
   * also matched by the `agents` selector. Defaults to `agentId` when omitted.
   */
  agentRef?: string
  /**
   * When this external agent is Claude Code running its own Claude settings
   * natively (`"shared"` for default shared `~/.claude/settings.json`, or
   * `"isolated"` for private `CLAUDE_CONFIG_DIR`), the Host Bridge omits ONLY
   * the plain `.claude/settings(.local).json` / plain OS managed groups that
   * Claude Code already runs itself — never dropping `.cognia/config.json`,
   * `plugin`, `builtin`, `managed-failure`, or Cognia-extended groups.
   */
  nativeClaudeSettings?: "shared" | "isolated"
}

/**
 * Determine whether an external agent runs Claude Code's native settings files
 * itself, so Cognia's Host Bridge deduplicates only those Claude settings files
 * without ever dropping `.cognia/config.json`, `plugin`, `builtin`,
 * `managed-failure`, or Cognia-extended hooks.
 */
export function nativeClaudeSettingsMode(options: {
  nativeManagedSettings?: boolean
  stateIsolated?: boolean
}): "shared" | "isolated" | undefined {
  if (!options.nativeManagedSettings) return undefined
  return options.stateIsolated ? "isolated" : "shared"
}

/**
 * Payload describing a consequential hook fire, surfaced so the manager can
 * forward it as a synthetic `hook_fire` ExternalAgentEvent and the chat can
 * render an inline hook-notice row. Mirrors the built-in agent's
 * `HookNoticePartData` (minus the part discriminant).
 */
export interface ExternalHookFireNotice {
  event: string
  toolName?: string
  outcome: "blocked" | "context" | "warning"
  block?: string
  additionalContext?: string
  warnings: string[]
  /**
   * For a block the host carries out by answering the agent's permission
   * request: `applied` once the deny reached the agent, `failed` when it could
   * not be delivered and the turn was stopped instead. `observed` for a block
   * or context on an event this bridge can only observe: nothing reached
   * the agent.
   */
  enforcement?: "applied" | "failed" | "observed"
}

/**
 * What the permission gate did with one request:
 *  - `allowed` — no hook blocked it; the caller shows or answers it as usual.
 *  - `denied` — a hook blocked it and the deny reached the agent.
 *  - `deny_failed` — a hook blocked it but the deny could not be delivered; the
 *    turn was stopped so the operation never runs.
 * Either way a blocked request must never be shown to anyone who could approve it.
 */
export type ExternalPermissionGateResult = "allowed" | "denied" | "deny_failed"

/** Sink the manager passes so a consequential fire reaches the chat timeline. */
export type EmitHookNotice = (notice: ExternalHookFireNotice) => void

/**
 * Build a notice from a hook decision, or `null` when the fire was a no-op.
 * Outcome precedence matches the Rust side: block > context > warning.
 */
export function noticeFromDecision(
  event: string,
  toolName: string | undefined,
  decision: AgentHookDecision | null
): ExternalHookFireNotice | null {
  if (!decision) return null
  const block = decision.block?.trim() || undefined
  const additionalContext = decision.additionalContext?.trim() || undefined
  const warnings = decision.warnings ?? []
  const outcome = block
    ? "blocked"
    : additionalContext
      ? "context"
      : warnings.length > 0
        ? "warning"
        : null
  if (!outcome) return null
  return { event, toolName, outcome, block, additionalContext, warnings }
}

/** System-A plugin hooks: the installed host's (possibly none), else the app's. */
function pluginHooks(): InstalledExternalAgentPluginHooks | null {
  const installed = getInstalledExternalAgentHost()
  return installed ? installed.hooks.pluginHooks : getPluginEventHooks()
}

function maybeEmit(emit: EmitHookNotice | undefined, notice: ExternalHookFireNotice | null): void {
  if (emit && notice) emit(notice)
}

/**
 * The notice for an event the host bridge only observes (every cell but the
 * prompt and permission gates is `observe` in `hostBridgeHookEffects`): a
 * block or added context is shown as observed, never as carried out.
 */
function observedNotice(
  event: string,
  toolName: string | undefined,
  decision: AgentHookDecision | null
): ExternalHookFireNotice | null {
  const notice = noticeFromDecision(event, toolName, decision)
  return notice && notice.outcome !== "warning" ? { ...notice, enforcement: "observed" } : notice
}

/**
 * Where a lifecycle event came from, as hooks read it in `event_source`:
 * `native` when the agent reported it, `synthesized` when the Host raised it
 * at the operation that started or ended the session because the agent reports
 * no such event (ADR-0040).
 */
export type HookEventSource = "native" | "synthesized"

/** A session's lifecycle as its hooks have seen it. */
interface SessionLifecycle {
  started: boolean
  ended: boolean
  /** The last turn's Stop or StopFailure already fired; activity clears it. */
  turnSettled: boolean
}

const lifecycles = new Map<string, SessionLifecycle>()

function lifecycleOf(ctx: AgentHookContext): SessionLifecycle {
  const key = `${ctx.agentId}\0${ctx.sessionId}`
  let lifecycle = lifecycles.get(key)
  if (!lifecycle) {
    lifecycle = { started: false, ended: false, turnSettled: false }
    lifecycles.set(key, lifecycle)
  }
  return lifecycle
}

/** Why a session started, as `SessionStart` matchers read it in `source`. */
export type ExternalSessionStartSource = "startup" | "resume"

/**
 * Fire `SessionStart` once per session: on the agent's own `session_start`, or
 * — for an agent that reports none — when the Host creates or resumes the
 * session. Whichever comes first fires; the other is a no-op.
 */
export async function startExternalAgentSession(
  ctx: AgentHookContext,
  source: ExternalSessionStartSource,
  eventSource: HookEventSource,
  emit?: EmitHookNotice
): Promise<void> {
  const lifecycle = lifecycleOf(ctx)
  if (lifecycle.started && !lifecycle.ended) return
  lifecycle.started = true
  lifecycle.ended = false
  lifecycle.turnSettled = false
  const d = await fireAgentHook("SessionStart", ctx, {
    payload: { source, event_source: eventSource },
  })
  maybeEmit(emit, observedNotice("SessionStart", undefined, d))
}

/**
 * Fire `SessionEnd` once per started session: on the agent's own
 * `session_end`, or when the Host closes, deletes or disconnects it. A turn's
 * end is `Stop`, never `SessionEnd`; a session that never started ends silently.
 */
export async function endExternalAgentSession(
  ctx: AgentHookContext,
  reason: string,
  eventSource: HookEventSource,
  emit?: EmitHookNotice
): Promise<void> {
  const key = `${ctx.agentId}\0${ctx.sessionId}`
  const lifecycle = lifecycles.get(key)
  lifecycles.delete(key)
  if (!lifecycle?.started || lifecycle.ended) return
  lifecycle.ended = true
  const d = await fireAgentHook("SessionEnd", ctx, {
    payload: { reason, event_source: eventSource },
  })
  maybeEmit(emit, observedNotice("SessionEnd", undefined, d))
}

/** The sessions of `agentId` whose `SessionStart` fired and that have not ended. */
export function liveExternalAgentHookSessions(agentId: string): string[] {
  const prefix = `${agentId}\0`
  return [...lifecycles.keys()]
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length))
}

/** Forget every session's lifecycle (tests). */
export function resetExternalAgentHookLifecycles(): void {
  lifecycles.clear()
}

/**
 * The `error` a `StopFailure` matcher reads, in Claude Code's vocabulary, from
 * an adapter's free-form error code and message; `unknown` when neither says.
 */
export function stopFailureKind(code: string | undefined, message: string | undefined): string {
  const text = `${code ?? ""} ${message ?? ""}`.toLowerCase()
  if (/rate.?limit|too many requests|\b429\b/.test(text)) return "rate_limit"
  if (/max.?(output.?)?tokens|output.?token.?limit/.test(text)) return "max_output_tokens"
  if (/billing|quota|insufficient.?(credit|balance|funds)|payment|\b402\b/.test(text))
    return "billing_error"
  if (/auth|unauthori[sz]ed|forbidden|api.?key|\b40[13]\b/.test(text))
    return "authentication_failed"
  if (/invalid.?request|bad request|\b400\b/.test(text)) return "invalid_request"
  if (/server.?error|overloaded|unavailable|internal error|\b5\d\d\b/.test(text))
    return "server_error"
  return "unknown"
}

/** What a `done` that did not succeed means for `StopFailure`'s `error`. */
function stopReasonFailure(stopReason: string | undefined): string {
  if (stopReason === "max_tokens") return "max_output_tokens"
  if (stopReason === "refusal") return "invalid_request"
  return "unknown"
}

/**
 * Resolve `tool_provenance` for an external-agent tool call. Bare tool names
 * on an external agent's surface belong to that agent (`kind: "agent"`);
 * MCP-namespaced names still resolve to their server. Omitted (null) when the
 * name is absent — hook scripts must tolerate the field being missing.
 */
function provenanceFor(ctx: AgentHookContext, toolName: string | undefined) {
  return resolveToolProvenance(toolName, {
    externalAgentId: ctx.agentKind === "external" ? ctx.agentId : undefined,
  })
}

/**
 * Shorthand for the tool-scoped payload: `tool_name`, `tool_input` when given,
 * `tool_provenance` when resolvable, and `tool_kind`: the kind the
 * agent's event declares, else the native name's (`hooks/tool-kinds.json`).
 * Any extra event fields merge on top.
 */
function toolPayload(
  ctx: AgentHookContext,
  toolName: string | undefined,
  extra: Record<string, unknown> = {},
  declaredKind?: string
): Record<string, unknown> {
  const provenance = provenanceFor(ctx, toolName)
  return {
    tool_name: toolName,
    tool_kind: hookToolKind(toolName, declaredKind),
    ...(provenance ? { tool_provenance: provenance } : {}),
    ...extra,
  }
}

/**
 * Call the Rust settings.json hook runtime for one external-agent lifecycle
 * event. Returns null on web/mobile or no match. An installed host runs
 * the event through its own hook plane. `acts` says what the caller does with
 * the decision (this bridge's row when omitted), which decides whether each
 * entry's decision took effect or was only observed.
 */
export async function fireAgentHook(
  event: string,
  ctx: AgentHookContext,
  opts?: { toolName?: string; payload?: Record<string, unknown>; acts?: HookEventActs }
): Promise<AgentHookDecision | null> {
  const decision = await runAgentHook(event, ctx, opts)
  return decision ? landEntryAudit(event, ctx, decision, opts?.acts ?? hostBridgeActs) : null
}

async function runAgentHook(
  event: string,
  ctx: AgentHookContext,
  opts?: { toolName?: string; payload?: Record<string, unknown> }
): Promise<AgentHookDecision | null> {
  if (ctx.credentialContext) {
    const { personalEgressFenced } = await import("@/lib/execution/personal-egress")
    if (await personalEgressFenced(ctx.credentialContext)) return null
  }
  const installed = getInstalledExternalAgentHost()
  if (installed) {
    try {
      return await installed.hooks.run(event, ctx, opts)
    } catch (e) {
      log.warn("installed_agent_hook_failed", { event, host: installed.kind, error: String(e) })
      return failedHookDecision(event, ctx)
    }
  }
  if (!isTauri()) return null
  try {
    const decision = await invoke<AgentHookDecision>("run_agent_hook", {
      event,
      sessionId: ctx.sessionId,
      cwd: ctx.cwd ?? null,
      toolName: opts?.toolName ?? null,
      agentKind: ctx.agentKind,
      agentRef: ctx.agentRef ?? ctx.agentId,
      payload: opts?.payload ?? null,
      ...(ctx.nativeClaudeSettings ? { nativeClaudeSettings: ctx.nativeClaudeSettings } : {}),
    })
    return decision ? piiSafeAgentDecision(decision) : null
  } catch (e) {
    log.warn("run_agent_hook_failed", { event, error: String(e) })
    return failedHookDecision(event, ctx)
  }
}

async function failedHookDecision(
  event: string,
  ctx: AgentHookContext
): Promise<AgentHookDecision> {
  const warnings = [`${event} hook execution failed`]
  if (!HOOK_GUARD_EVENTS.includes(event)) return { warnings }
  // Direct callers have no connection preflight. If the Host cannot answer
  // either query, there is no evidence that this guard is optional.
  const required = ctx.managedEvents ?? (await managedHookEvents(ctx).catch(() => null))
  if (required && !required.includes(event)) return { warnings }
  return { block: `Cannot enforce ${event} hook policy`, warnings }
}

/**
 * Fire the observational hooks for one event — the System-A plugin hooks
 * (`onExternalAgentToolCall`) and the System-B settings hooks (SessionStart,
 * PostToolUse/Failure, Stop, SessionEnd, StopFailure). A turn ends in `Stop`
 * (or `StopFailure`); `SessionEnd` fires only when the session ends.
 * Never throws.
 */
export async function observeExternalAgentEvent(
  ctx: AgentHookContext,
  event: ExternalAgentEvent,
  emit?: EmitHookNotice
): Promise<void> {
  const plugin = pluginHooks()
  const lifecycle = lifecycleOf(ctx)
  // A new turn's activity: its own Stop or StopFailure may fire again.
  if (event.type !== "done" && event.type !== "error" && event.type !== "hook_fire")
    lifecycle.turnSettled = false
  switch (event.type) {
    case "session_start":
      await startExternalAgentSession(ctx, "startup", "native", emit)
      break
    case "session_end":
      await endExternalAgentSession(ctx, event.reason ?? "other", "native", emit)
      break
    case "tool_use_start":
      plugin?.dispatchExternalAgentToolCall(
        ctx.agentId,
        ctx.sessionId,
        event.toolName,
        event.rawInput ?? {},
        ...(ctx.credentialContext ? [ctx.credentialContext] : [])
      )
      break
    case "tool_result": {
      const failed = event.isError === true
      const evName = failed ? "PostToolUseFailure" : "PostToolUse"
      const toolName = event.toolName ?? "unknown"
      const d = await fireAgentHook(evName, ctx, {
        toolName,
        payload: toolPayload(
          ctx,
          toolName,
          { tool_use_id: event.toolUseId, is_error: failed, tool_response: event.result },
          event.kind
        ),
      })
      maybeEmit(emit, observedNotice(evName, toolName, d))
      break
    }
    case "done": {
      // One settlement per turn: an `error` already ended it, and a turn the
      // user interrupted runs no Stop hooks, as in Claude Code.
      if (lifecycle.turnSettled || event.stopReason === "cancelled") break
      lifecycle.turnSettled = true
      if (event.success) {
        const d = await fireAgentHook("Stop", ctx, {
          payload: { stop_hook_active: false, event_source: "native" },
        })
        maybeEmit(emit, observedNotice("Stop", undefined, d))
      } else {
        const d = await fireAgentHook("StopFailure", ctx, {
          payload: {
            error: stopReasonFailure(event.stopReason),
            error_details: event.stopReason ?? null,
            event_source: "native",
          },
        })
        maybeEmit(emit, observedNotice("StopFailure", undefined, d))
      }
      break
    }
    case "error": {
      if (lifecycle.turnSettled) break
      lifecycle.turnSettled = true
      const d = await fireAgentHook("StopFailure", ctx, {
        payload: {
          error: stopFailureKind(event.code, event.error),
          error_details: event.error,
          event_source: "native",
        },
      })
      maybeEmit(emit, observedNotice("StopFailure", undefined, d))
      break
    }
    default:
      break
  }
}

/** A `UserPromptSubmit` hook refused the prompt; the agent never received it. */
export class ExternalPromptBlockedError extends Error {
  readonly code = "hook_blocked"
  constructor(readonly reason: string) {
    super(`A UserPromptSubmit hook blocked the prompt: ${reason}`)
    this.name = "ExternalPromptBlockedError"
  }
}

/**
 * Run the `UserPromptSubmit` hooks before the host sends `prompt` to the
 * agent, as the Claude Agent SDK does for its own turns. A block throws
 * {@link ExternalPromptBlockedError}; added context is appended to the prompt
 * the agent receives.
 */
export async function admitExternalAgentPrompt(
  ctx: AgentHookContext,
  prompt: string,
  emit?: EmitHookNotice
): Promise<string> {
  const decision = await fireAgentHook("UserPromptSubmit", ctx, { payload: { prompt } })
  maybeEmit(emit, noticeFromDecision("UserPromptSubmit", undefined, decision))
  const block = decision?.block?.trim()
  if (block) throw new ExternalPromptBlockedError(block)
  const context = decision?.additionalContext?.trim()
  return context ? `${prompt}\n\n${context}` : prompt
}

/**
 * The hook events at which a managed group applies to this agent: what the host
 * must be able to enforce before the agent starts (ADR-0040).
 * An installed host answers from its own hook plane. `null` when this shell
 * cannot read managed settings (web, mobile) — it starts no agent process
 * either.
 */
export async function managedHookEvents(ctx: AgentHookContext): Promise<string[] | null> {
  const installed = getInstalledExternalAgentHost()
  if (installed) return installed.hooks.managedEvents(ctx)
  if (!isTauri()) return null
  return invoke<string[]>("managed_hook_events", {
    cwd: ctx.cwd ?? null,
    agentKind: ctx.agentKind,
    agentRef: ctx.agentRef ?? ctx.agentId,
  })
}

/**
 * Permission gate for an external-agent tool call. Runs the blocking
 * `PreToolUse` hook and then, for a call that would ask someone, the blocking
 * `PermissionRequest` hook; when either blocks it denies the permission
 * through `deny`.
 *
 * A deny that cannot be delivered leaves the agent waiting on a request nobody
 * may approve, so the gate stops the turn through `cancel` and says so: the
 * notice carries `enforcement: "failed"` rather than reading as a block that
 * took effect. The caller suppresses the request unless the result is
 * `allowed`.
 */
export async function gateExternalAgentPermission(
  ctx: AgentHookContext,
  event: ExternalAgentPermissionRequestEvent,
  deny: (requestId: string, reason: string) => Promise<void>,
  emit?: EmitHookNotice,
  cancel?: () => Promise<void>
): Promise<ExternalPermissionGateResult> {
  const req = event.request
  const toolName = req.toolInfo?.name ?? "unknown"
  const requestId = req.requestId ?? req.id
  const toolInput = req.rawInput ?? {}
  // What the call does, as the agent's request states it.
  const declaredKind = req.kind ?? req.toolInfo?.category

  // A hook-check ask is a call the agent would have run unasked: no
  // permission dialog would have shown, so neither the plugin hooks nor
  // `PermissionRequest` hear of it — only `PreToolUse` decides.
  if (!req.hookCheck) {
    pluginHooks()?.dispatchExternalAgentPermissionRequest(
      ctx.agentId,
      ctx.sessionId,
      toolName,
      req.reason,
      ...(ctx.credentialContext ? [ctx.credentialContext] : [])
    )
  }

  const pre = await fireAgentHook("PreToolUse", ctx, {
    toolName,
    payload: toolPayload(ctx, toolName, { tool_input: toolInput }, declaredKind),
  })
  let hookEvent = "PreToolUse"
  let decision = pre
  // `PermissionRequest` runs where Claude Code runs it: once a call that
  // survived `PreToolUse` would ask someone. Its block denies like one.
  if (!pre?.block?.trim() && !req.hookCheck) {
    maybeEmit(emit, noticeFromDecision("PreToolUse", toolName, pre))
    hookEvent = "PermissionRequest"
    decision = await fireAgentHook("PermissionRequest", ctx, {
      toolName,
      payload: toolPayload(ctx, toolName, { tool_input: toolInput }, declaredKind),
    })
  }

  // Surface any consequential fire (block / context / warnings) as an inline
  // hook row — the external analog of the built-in agent's hook_fire. A block
  // is reported once its deny was attempted, with what actually happened.
  const decided = noticeFromDecision(hookEvent, toolName, decision)
  const block = decision?.block
  if (!block) {
    maybeEmit(emit, decided)
    return "allowed"
  }
  const notice: ExternalHookFireNotice = decided ?? {
    event: hookEvent,
    toolName,
    outcome: "blocked",
    block,
    warnings: decision?.warnings ?? [],
  }

  let deliveryError: string | null = null
  try {
    await deny(requestId, block)
  } catch (e) {
    deliveryError = e instanceof Error ? e.message : String(e)
  }
  if (deliveryError === null) {
    maybeEmit(emit, { ...notice, enforcement: "applied" })
    void fireAgentHook("PermissionDenied", ctx, {
      toolName,
      payload: toolPayload(ctx, toolName, { reason: block }, declaredKind),
    })
    return "denied"
  }

  log.warn("permission_deny_failed", { agentId: ctx.agentId, error: deliveryError })
  const warnings = [...notice.warnings, `deny not delivered: ${deliveryError}`]
  if (cancel) {
    try {
      await cancel()
    } catch (e) {
      warnings.push(`turn could not be stopped: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  maybeEmit(emit, { ...notice, warnings, enforcement: "failed" })
  return "deny_failed"
}
