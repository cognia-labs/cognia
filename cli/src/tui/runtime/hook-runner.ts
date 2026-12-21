/**
 * Runtime hook runner — the bridge between the live turn and the committed hook
 * engine core (`cli/src/hooks/*`). It reads the hooks once, through the same
 * resolver the sidecar injection uses (`resolveCliHooksConfig`), then:
 *
 * - `onCapture(event)` classifies a stream event (PostToolUse / PostCompact) and
 *   fires its matching command handlers (observational, fire-and-forget).
 * - `onStop(ok)` fires `Stop` / `StopFailure` at turn end.
 * - `onPrompt(text)` fires `UserPromptSubmit` before a turn (observational here).
 * - `preToolUse(tool, input)` fires `PreToolUse` and AWAITS a deny decision, so a
 *   non-zero-exit guard command can block an approval-gated tool.
 *
 * The shell spawn and the file system are injected so this unit-tests without
 * disk or a real subprocess. `command` and `http` handlers run (the shared
 * `run-hooks` core); plugin and model-backed handlers report that they cannot.
 */
import { spawn as nodeSpawn } from "node:child_process"

import { classifyEvent } from "../../hooks/classify"
import {
  hasAnyHookGroup,
  resolveCliHooksConfig,
  type ResolveCliHooksDeps,
} from "../../hooks/resolve-hooks-config"
import { runHooks } from "../../hooks/run-hooks"
import { HOOK_EVENTS, type HookEvent, type HooksConfig } from "../../hooks/types"
import type { CaptureStreamEvent } from "@/lib/ai/agent/execution/capture-types"
import { resolveToolProvenance } from "@/lib/ai/agent/execution/hooks/tool-provenance"

/**
 * Events owned by the AI-SDK runtime (`sidecar/src/hooks/ai-sdk-lifecycle.ts`).
 * AI-SDK does NOT fire `PostCompact`, `PermissionRequest`, `Notification`, or
 * `PermissionDenied` — those remain owned by the TUI runner.
 */
const AI_SDK_OWNED_EVENTS: ReadonlySet<HookEvent> = new Set<HookEvent>([
  "SessionStart",
  "SessionEnd",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "UserPromptSubmit",
  "Stop",
  "StopFailure",
  "PreCompact",
])

/** Events owned by external backends via the tool-host MCP bridge only. */
const EXTERNAL_BACKEND_OWNED_EVENTS: ReadonlySet<HookEvent> = new Set<HookEvent>([
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
])

const ALL_HOOK_EVENTS: ReadonlySet<HookEvent> = new Set<HookEvent>(HOOK_EVENTS)

export interface HookRunnerDeps extends ResolveCliHooksDeps {
  spawn?: typeof nodeSpawn
  /**
   * Explicit boolean override for tests or callers that know whether the
   * sidecar owns every lifecycle event.
   */
  sdkNativeHooks?: boolean
  /**
   * Exact set of events the sidecar/backend already fires natively.
   * Takes precedence over backend/provider inference when supplied.
   */
  sidecarOwnedEvents?: ReadonlySet<HookEvent>
  /** Active agent backend (`"builtin"` vs external backend id). */
  backend?: string
  /** Active provider when running the built-in backend (`"anthropic"` vs AI-SDK providers). */
  provider?: string
}

/**
 * Determine which hook events the sidecar/backend owns so the TUI runner
 * neither double-fires SDK-owned hooks nor silently drops hooks that AI-SDK
 * or external backends never emit.
 */
export function resolveSidecarOwnedEvents(
  deps: Pick<HookRunnerDeps, "sdkNativeHooks" | "sidecarOwnedEvents" | "backend" | "provider">,
  config: HooksConfig
): ReadonlySet<HookEvent> {
  if (deps.sidecarOwnedEvents) return deps.sidecarOwnedEvents
  if (deps.sdkNativeHooks === true) return ALL_HOOK_EVENTS
  if (deps.sdkNativeHooks === false) return new Set()
  if (!hasAnyHookGroup(config)) return new Set()
  // External backends only route MCP tool calls through our tool-host; TUI must
  // still fire SessionStart/End, UserPromptSubmit, Stop, Permission*, Notification.
  if (deps.backend && deps.backend !== "builtin") {
    return EXTERNAL_BACKEND_OWNED_EVENTS
  }
  // Built-in non-Anthropic providers run on AI-SDK, which does not fire TUI
  // permission/notification events natively.
  if (deps.provider && deps.provider !== "anthropic") {
    return AI_SDK_OWNED_EVENTS
  }
  // Built-in Anthropic runs on Claude Agent SDK, which fires all events natively.
  return ALL_HOOK_EVENTS
}

export interface PreToolHookDecision {
  deny: boolean
  reason?: string
}

export interface HookRunner {
  /** Classify + fire lifecycle hooks for one capture event (fire-and-forget). */
  onCapture(event: CaptureStreamEvent): void
  /** Fire `Stop` / `StopFailure` at turn end (fire-and-forget). */
  onStop(ok: boolean): void
  /** Fire `UserPromptSubmit` before a turn (fire-and-forget). */
  onPrompt(prompt: string): void
  /** Fire `PreToolUse` and await a deny decision for an approval-gated tool. */
  preToolUse(toolName: string, input: unknown): Promise<PreToolHookDecision>
  /** Fire `SessionStart` when a chat session begins (mount / `/clear` / `/resume`). */
  onSessionStart(sessionId: string): void
  /** Fire `SessionEnd` when a session is torn down (`/clear`, exit). */
  onSessionEnd(sessionId: string): void
  /** Fire `PermissionRequest` + `Notification` when a tool needs approval — the
   * "Claude needs your attention" moment (Claude Code parity). */
  onPermissionRequest(toolName: string, input: unknown): void
  /** Fire `PermissionDenied` when the user (or a hook) denies a tool. */
  onPermissionDenied(toolName: string, reason?: string): void
}

/**
 * Build a {@link HookRunner}. The hook config is read once at construction; the
 * returned runner is cheap to call per event. A config with no groups for an
 * event short-circuits to a no-op (the common case), so the hot path costs one
 * map lookup when no hooks are configured.
 */
export function createHookRunner(deps: HookRunnerDeps): HookRunner {
  const spawn = deps.spawn ?? nodeSpawn
  const { hooks: config, allowedHttpHookUrls } = resolveCliHooksConfig(deps)

  const ownedBySidecar = resolveSidecarOwnedEvents(deps, config)

  const groupsFor = (event: HookEvent) => (ownedBySidecar.has(event) ? [] : (config[event] ?? []))

  // `tool_provenance` rides on every tool-scoped payload, same contract as the
  // sidecar rail: resolved by name shape; plugin ids resolve to "unknown" and
  // `declared_by` is absent for plugin/mcp tools here because this dormant
  // fallback has no session manifest or mcp config map (the sidecar owns the
  // live rail and resolves real ids + declaring files there).
  const withProvenance = (payload: Record<string, unknown>): Record<string, unknown> => {
    const provenance = resolveToolProvenance(payload.tool_name)
    return provenance ? { ...payload, tool_provenance: provenance } : payload
  }

  const fireLifecycle = (event: HookEvent, payload: Record<string, unknown>): void => {
    const groups = groupsFor(event)
    if (groups.length === 0) return
    // Observational: run the command handlers for their side effects; deny is
    // meaningless for lifecycle events, so the decision is intentionally ignored.
    void runHooks({
      event,
      payload: withProvenance(payload),
      groups,
      allowedHttpHookUrls,
      spawn,
    }).catch(() => {})
  }

  return {
    onCapture(event) {
      const classified = classifyEvent(event)
      if (classified) fireLifecycle(classified.event, classified.fields)
    },
    onStop(ok) {
      fireLifecycle(ok ? "Stop" : "StopFailure", {})
    },
    onPrompt(prompt) {
      fireLifecycle("UserPromptSubmit", { prompt })
    },
    async preToolUse(toolName, input) {
      const groups = groupsFor("PreToolUse")
      if (groups.length === 0) return { deny: false }
      const res = await runHooks({
        event: "PreToolUse",
        toolName,
        payload: withProvenance({ tool_name: toolName, tool_input: input }),
        groups,
        allowedHttpHookUrls,
        spawn,
      })
      return res.deny ? { deny: true, reason: res.reason } : { deny: false }
    },
    onSessionStart(sessionId) {
      fireLifecycle("SessionStart", { session_id: sessionId })
    },
    onSessionEnd(sessionId) {
      fireLifecycle("SessionEnd", { session_id: sessionId })
    },
    onPermissionRequest(toolName, input) {
      fireLifecycle("PermissionRequest", { tool_name: toolName, tool_input: input })
      // A permission prompt is the canonical "needs your attention" event.
      fireLifecycle("Notification", {
        message: `Permission required for ${toolName}`,
        tool_name: toolName,
      })
    },
    onPermissionDenied(toolName, reason) {
      fireLifecycle("PermissionDenied", {
        tool_name: toolName,
        ...(reason ? { reason } : {}),
      })
    },
  }
}
