import { spawn as nodeSpawn } from "node:child_process"
import os from "node:os"

import { postToolHookFeedback, type HookDecision } from "@cognia/hooks-kernel"
import {
  resolveToolProvenance,
  type ToolProvenanceManifestEntry,
} from "@/lib/ai/agent/execution/hooks/tool-provenance"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"

import { resolveHome } from "../../config/load"
import { createPluginHookLayerResolver } from "../../hooks/plugin-hooks"
import { resolveCliHooksConfig } from "../../hooks/resolve-hooks-config"
import { runHooks, type Spawn } from "../../hooks/run-hooks"
import type { HookEvent, HooksConfig } from "../../hooks/types"

/**
 * The settings.json tool hooks (`PreToolUse`, `PostToolUse`,
 * `PostToolUseFailure`) for the calls the CLI's tool-host broker runs for an
 * external agent (ADR-0040, 2026-11-24 amendment, D12). The agent's own tools
 * reach the hooks through its hook plane; Cognia's tools reach the agent only
 * through the broker, so the broker holds each call as the sidecar's tool host
 * does on the desktop: the same decisions, read through the same kernel
 * helpers.
 *
 * The scopes are read for every call (`resolveCliHooksConfig`: managed, user,
 * a trusted folder's project and local files, plugins and built-ins), so a
 * trust revocation or a settings edit reaches the next call.
 */

/** What the `PreToolUse` hooks decided about one call. */
export interface ToolHostPreToolVerdict {
  /** A hook denied the call; the reason is what the agent reads. */
  deny?: string
  /**
   * A decision short of deny: `allow` answers an ordinary approval, `ask`
   * forces one. Neither lifts a denial. Absent for no decision and `defer`,
   * which this rail has no caller to hand to.
   */
  permission?: "allow" | "ask"
  /** The input a hook rewrote the call to. */
  updatedInput?: unknown
  /** Context a hook added; the agent reads it with the call's result. */
  additionalContext?: string
}

/** What the `PostToolUse` / `PostToolUseFailure` hooks made of one result. */
export interface ToolHostPostToolResult {
  /** Replaces the tool's output. */
  updatedOutput?: unknown
  /** What the agent reads after the output. */
  feedback?: string
}

export interface ToolHostSettingsHooks {
  preToolUse(call: {
    toolName: string
    input: unknown
    credentialContext?: PersonalCredentialContext
  }): Promise<ToolHostPreToolVerdict>
  postToolUse(call: {
    toolName: string
    input: unknown
    output: unknown
    isError: boolean
    credentialContext?: PersonalCredentialContext
  }): Promise<ToolHostPostToolResult>
}

export interface ToolHostSettingsHooksDeps {
  /** The chat that owns the broker: what a hook reads as `session_id`. */
  sessionId: string
  cwd: string
  /** The external agent the calls are made for (`agent_ref`; `agent_kind` is `external`). */
  agentRef?: string
  pluginTools?: readonly ToolProvenanceManifestEntry[]
  /** The session's current permission mode, read per call. */
  permissionMode: () => string | undefined
  /** The hooks for the folder; defaults to the CLI resolver over the CLI home. */
  resolve?: (cwd: string) => HooksConfig
  spawn?: Spawn
}

/**
 * What the tool host does with each event's decision: a `PreToolUse`
 * hook may deny, answer the permission, rewrite the input or add context; a
 * post-tool hook may rewrite the output or add feedback.
 */
const TOOL_HOST_ACTS: Partial<Record<HookEvent, readonly string[]>> = {
  PreToolUse: ["deny", "ask", "rewrite", "inject"],
  PostToolUse: ["rewrite", "inject"],
  PostToolUseFailure: ["rewrite", "inject"],
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined
}

export function createToolHostSettingsHooks(
  deps: ToolHostSettingsHooksDeps
): ToolHostSettingsHooks {
  const resolvePluginLayers = createPluginHookLayerResolver()
  const spawn = deps.spawn ?? (nodeSpawn as unknown as Spawn)

  async function fire(
    event: HookEvent,
    toolName: string,
    fields: Record<string, unknown>,
    credentialContext: PersonalCredentialContext | undefined
  ): Promise<HookDecision | null> {
    const { hooks, allowedHttpHookUrls } = deps.resolve
      ? { hooks: deps.resolve(deps.cwd), allowedHttpHookUrls: undefined }
      : resolveCliHooksConfig({
          home: resolveHome(process.env, os.homedir()),
          cwd: deps.cwd,
          resolvePluginLayers,
        })
    const groups = hooks[event] ?? []
    if (groups.length === 0) return null
    const mode = deps.permissionMode()
    const provenance = resolveToolProvenance(toolName, deps)
    const res = await runHooks({
      event,
      toolName,
      payload: {
        session_id: deps.sessionId,
        cwd: deps.cwd,
        ...(mode ? { permission_mode: mode } : {}),
        ...fields,
        ...(provenance ? { tool_provenance: provenance } : {}),
      },
      groups,
      allowedHttpHookUrls,
      spawn,
      identity: { agentKind: "external", ...(deps.agentRef ? { agentRef: deps.agentRef } : {}) },
      ...(credentialContext ? { credentialContext } : {}),
      trace: { sessionId: deps.sessionId, acts: TOOL_HOST_ACTS[event] ?? ["observe"] },
    })
    // `runHooks` has put it through the PII gate.
    return res.decision
  }

  return {
    async preToolUse({ toolName, input, credentialContext }) {
      const decision = await fire("PreToolUse", toolName, { tool_input: input }, credentialContext)
      if (!decision) return {}
      if (decision.block !== undefined) return { deny: decision.block }
      const verdict: ToolHostPreToolVerdict = {}
      if (decision.permissionDecision === "allow" || decision.permissionDecision === "ask") {
        verdict.permission = decision.permissionDecision
      }
      if (decision.updatedInput !== undefined) verdict.updatedInput = decision.updatedInput
      const additionalContext = textOf(decision.additionalContext)
      if (additionalContext) verdict.additionalContext = additionalContext
      return verdict
    },

    async postToolUse({ toolName, input, output, isError, credentialContext }) {
      const decision = await fire(
        isError ? "PostToolUseFailure" : "PostToolUse",
        toolName,
        { tool_input: input, ...(isError ? { error: output } : { tool_response: output }) },
        credentialContext
      )
      if (!decision) return {}
      const result: ToolHostPostToolResult = {}
      if (decision.updatedToolOutput !== undefined)
        result.updatedOutput = decision.updatedToolOutput
      const feedback = postToolHookFeedback(decision)
      if (feedback) result.feedback = feedback
      return result
    },
  }
}
