/**
 * The settings.json lifecycle hooks on the AI SDK rail (ADR-0040, 2026-11-24
 * amendment, D12).
 *
 * The Claude Agent SDK fires settings hooks itself, through the callbacks
 * `buildAgentHooks` registers. `streamText` has no hook system, so the AI SDK
 * runtime calls these at its own seams instead, and every one runs through the
 * same {@link runSettingsHookEvent}: one matcher, one merge, one failure
 * contract, one fire/audit frame, whichever runtime the turn ran on.
 *
 * What each event can do here (also recorded in the capability table):
 *  - `UserPromptSubmit` — deny (the prompt never reaches the model) and inject.
 *  - `PreToolUse` — deny, ask, allow, rewrite and inject, through the
 *    permission gate (`ToolLifecycleHooks`, built-in, plugin and MCP tools).
 *  - `PostToolUse` / `PostToolUseFailure` — rewrite the output and feed back
 *    (a block reason or added context the model reads after the output).
 *  - `Stop` — deny: the turn continues with the hook's reason as the next
 *    instruction, `stop_hook_active` set, as Claude Code does.
 *  - `SessionStart` — inject into the session's first turn.
 *  - `StopFailure`, `SessionEnd`, `PreCompact` — observe.
 * Every other event has no seam on this rail and never fires.
 */

import { postToolHookFeedback } from "@cognia/hooks-kernel"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { raceDeadline } from "../shared/deadline.ts"
import type {
  PostToolHookResult,
  PreToolHookVerdict,
  ToolLifecycleHooks,
} from "../shared/tool-lifecycle-hooks.ts"
import { runSettingsHookEvent } from "./settings-event.ts"
import type { HookDecision, HookDeps, HookInput, HooksConfig } from "./kernel/types.ts"
import { groupsForEvent } from "./run-groups.ts"
import {
  buildWorkspaceStartupSnapshot,
  DEFAULT_SNAPSHOT_TIMEOUT_MS,
  type WorkspaceSnapshotOptions,
} from "../shared/workspace-snapshot.ts"

/** The events this rail fires. */
export const AI_SDK_HOOK_EVENTS = [
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "StopFailure",
  "SessionStart",
  "SessionEnd",
  "PreCompact",
] as const

export type AiSdkHookEvent = (typeof AI_SDK_HOOK_EVENTS)[number]

export interface AiSdkSettingsHooks extends ToolLifecycleHooks {
  /** Whether any group is configured for `event`. */
  has(event: AiSdkHookEvent): boolean
  userPromptSubmit(
    prompt: string,
    signal?: AbortSignal
  ): Promise<{ block?: string; additionalContext?: string }>
  sessionStart(
    source: "startup" | "resume",
    signal?: AbortSignal
  ): Promise<{ additionalContext?: string }>
  sessionEnd(reason: string): Promise<void>
  /** `block` is the reason the turn must continue with. */
  stop(
    input: { stopHookActive: boolean; lastAssistantMessage: string },
    signal?: AbortSignal
  ): Promise<{ block?: string }>
  stopFailure(error: string): Promise<void>
  preCompact(trigger: "auto" | "manual", customInstructions: string | undefined): Promise<void>
}

export interface AiSdkHookSession extends HookDeps {
  /** The runtime's own session id — what a hook reads as `session_id`. */
  sdkSessionId: string
  /** The session's permission mode as of the event (it can change mid-session). */
  permissionMode: () => string | undefined
  /**
   * Optional budgeted dynamic workspace snapshot injected via `SessionStart`
   * (only when enabled for repo-exploration sessions; keeps cached system prompt intact).
   */
  workspaceSnapshot?:
    | (Pick<WorkspaceSnapshotOptions, "maxChars" | "timeoutMs" | "runGit"> & {
        enabled?: boolean | undefined
      })
    | undefined
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined
}

/**
 * The session's settings hooks, or `null` when none of this rail's events has
 * a configured group (the runtime then skips every seam).
 */
export function createAiSdkSettingsHooks(
  hooksConfig: HooksConfig | null | undefined,
  session: AiSdkHookSession
): AiSdkSettingsHooks | null {
  const snapshotEnabled = session.workspaceSnapshot?.enabled === true
  const configured = new Set<AiSdkHookEvent>(
    hooksConfig && typeof hooksConfig === "object"
      ? AI_SDK_HOOK_EVENTS.filter((event) => groupsForEvent(hooksConfig, event).length > 0)
      : []
  )
  if (configured.size === 0 && !snapshotEnabled) return null

  const fire = async (
    event: AiSdkHookEvent,
    fields: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<HookDecision | null> => {
    if (!configured.has(event) || !hooksConfig) return null
    const mode = session.permissionMode()
    const input: HookInput = {
      hook_event_name: event,
      session_id: session.sdkSessionId,
      ...(session.cwd ? { cwd: session.cwd } : {}),
      ...(mode ? { permission_mode: mode } : {}),
      ...fields,
    }
    // Already through the PII gate: `runSettingsHookEvent` applies it before
    // anything sees the decision.
    return runSettingsHookEvent(
      event,
      hooksConfig,
      { ...session, supportsDefer: false },
      input,
      signal
    )
  }

  /** Observational events: a failure never reaches the turn. */
  const observe = async (event: AiSdkHookEvent, fields: Record<string, unknown>) => {
    try {
      await fire(event, fields)
    } catch (error) {
      session.log?.("warn", `agent-hook ${event} failed: ${String(error)}`)
    }
  }

  return {
    has: (event) => configured.has(event) || (event === "SessionStart" && snapshotEnabled),

    async userPromptSubmit(prompt, signal) {
      const decision = await fire("UserPromptSubmit", { prompt }, signal)
      if (!decision) return {}
      if (decision.block !== undefined) return { block: decision.block }
      const additionalContext = textOf(decision.additionalContext)
      return additionalContext ? { additionalContext } : {}
    },

    async preToolUse({ toolName, input }, signal): Promise<PreToolHookVerdict> {
      const decision = await fire("PreToolUse", { tool_name: toolName, tool_input: input }, signal)
      if (!decision) return {}
      if (decision.block !== undefined) return { deny: decision.block }
      const verdict: PreToolHookVerdict = {}
      // `defer` hands the decision to a caller that resumes the turn; this
      // rail has none, so it is no decision and the ladder decides.
      if (decision.permissionDecision === "allow" || decision.permissionDecision === "ask") {
        verdict.permission = decision.permissionDecision
      }
      if (decision.updatedInput !== undefined) verdict.updatedInput = decision.updatedInput
      const additionalContext = textOf(decision.additionalContext)
      if (additionalContext) verdict.additionalContext = additionalContext
      return verdict
    },

    async postToolUse({ toolName, toolUseId, input, output, isError }, signal) {
      const decision = await fire(
        isError ? "PostToolUseFailure" : "PostToolUse",
        {
          tool_name: toolName,
          tool_input: input,
          ...(toolUseId ? { tool_use_id: toolUseId } : {}),
          ...(isError ? { error: output } : { tool_response: output }),
        },
        signal
      )
      if (!decision) return {}
      const result: PostToolHookResult = {}
      if (decision.updatedToolOutput !== undefined)
        result.updatedOutput = decision.updatedToolOutput
      const feedback = postToolHookFeedback(decision)
      if (feedback) result.feedback = feedback
      return result
    },

    async sessionStart(source, signal) {
      const parts: string[] = []
      if (snapshotEnabled && !signal?.aborted && session.personalEgressFenced?.() === false) {
        // Include the fresh Host check in the budget. A late trust reply must
        // never kick off a directory scan after the turn has moved on.
        const timeoutMs = session.workspaceSnapshot?.timeoutMs ?? DEFAULT_SNAPSHOT_TIMEOUT_MS
        const deadline = new AbortController()
        const scanSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal
        const collect = async () => {
          if (!(await session.projectContentAllowed?.()) || session.personalEgressFenced?.())
            return null
          return buildWorkspaceStartupSnapshot(session.cwd, {
            source,
            maxChars: session.workspaceSnapshot?.maxChars,
            timeoutMs,
            runGit: session.workspaceSnapshot?.runGit,
            signal: scanSignal,
          })
        }
        const snap = await raceDeadline(
          collect(),
          timeoutMs,
          () => {
            deadline.abort()
            return null
          },
          { ref: true }
        )
        if (snap?.text && !session.personalEgressFenced() && hasNoLeakingPiiDeep(snap.text))
          parts.push(snap.text)
      }
      const decision = await fire("SessionStart", { source }, signal)
      const hookContext = textOf(decision?.additionalContext)
      if (hookContext) parts.push(hookContext)
      const additionalContext = parts.join("\n\n")
      return additionalContext ? { additionalContext } : {}
    },

    sessionEnd: (reason) => observe("SessionEnd", { reason }),

    async stop({ stopHookActive, lastAssistantMessage }, signal) {
      const decision = await fire(
        "Stop",
        { stop_hook_active: stopHookActive, last_assistant_message: lastAssistantMessage },
        signal
      )
      return decision?.block !== undefined ? { block: decision.block } : {}
    },

    stopFailure: (error) => observe("StopFailure", { error }),

    preCompact: (trigger, customInstructions) =>
      observe("PreCompact", {
        trigger,
        custom_instructions: customInstructions ?? "",
      }),
  }
}
