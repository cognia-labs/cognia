// The ai-sdk rail's permission gate (ADR-0043 Phase A).
//
// `streamText` has no provider-side permission modes, so this rail climbs the
// full ladder: plan, dontAsk and bypassPermissions are emulated here, and a
// gate with no way to ask the user lets only read-only built-ins through. The
// gate resolves with the input to run and throws to deny, which the AI SDK
// surfaces as a `tool-error` the model can recover from.

import { randomUUID } from "node:crypto"
import { personalToolDenied, personalEgressState } from "../personal-egress.ts"
import { PERSONAL_EGRESS_DENIAL } from "@cognia/agent-contracts/personal-egress"

import type { HostRpcClient } from "../../platform/host-rpc.ts"
import { buildPluginAccessMap } from "../confinement/classify.ts"
import type { DoomLoopGuard } from "../doom-loop.ts"
import { BUILTIN_SERVER_NAME } from "../tool-catalog/catalog.ts"
import { createWorkspaceTrustGate } from "../workspace-trust.ts"
import {
  attachPreToolContext,
  type PreToolHookVerdict,
  type ToolLifecycleHooks,
} from "../../shared/tool-lifecycle-hooks.ts"
import { PLUGIN_TOOLS_SERVER_NAME, splitToolName } from "../tool-catalog/names.ts"
import { awaitApproval } from "./approval.ts"
import type { PendingApproval } from "./approval.ts"
import {
  EMPTY_PLUGIN_CLASS_INDEX,
  SANDBOXED_TOOLS_PLUGIN_ID,
  buildPluginClassIndex,
  explicitToolAllowedFrame,
  explicitToolMustAsk,
  explicitToolObserved,
  profileDenialMessage,
  profileVerdict,
  readApprovalTtlMs,
  readExplicitToolPolicy,
  readPermissionProfile,
  readSandboxAttested,
  requestPermissionClass,
} from "./permission-classes.ts"
import {
  buildApprovalRequiredSet,
  buildPerCallApprovalSet,
  decidePermission,
  firstHardDenial,
  requiresPerCallApproval,
  toolPermissionDecision,
} from "./ladder.ts"
import type { DenyReason, PermissionSendOptions, RailProfile } from "./ladder.ts"

/**
 * Built-in file-edit-class tools auto-approved in `acceptEdits` mode — the
 * write/edit family a user who "accepted edits" implicitly trusts. Mirrors the
 * Anthropic SDK's native `acceptEdits` and the ACP client's edit auto-approval
 * (`packages/agent-acp/src/client.ts`) so the AI-SDK path stops prompting for
 * every edit. DELIBERATELY excludes exec/process/git-mutation tools (bash,
 * shell, start_process, git_commit, …) — those
 * still route through the normal approval policy. Read-only tools are already
 * auto-approved upstream, so they aren't listed here. */
const ACCEPT_EDITS_TOOL_NAMES: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "multi_edit",
  "apply_patch",
  "NotebookEdit",
  "file_append",
  "file_binary_write",
  "directory_create",
  "file_copy",
  "file_move",
  "file_rename",
])

/**
 * The first-party sandboxed-tools plugin's file editors, and the lightweight
 * SSH workspace's file write: the remote stand-ins for a local edit.
 */
const ACCEPT_EDITS_PLUGIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "sandbox_write",
  "sandbox_edit",
  "sandbox_text_editor",
  "ssh_workspace_write",
])

export const AI_SDK_RAIL: RailProfile = {
  steps: [
    "interrupted",
    // Explicit policy decisions precede every mode and remembered grant.
    "ruleset",
    "sandbox-scope",
    // An unattended run's denied classes (ADR-0224 A7).
    "profile",
    "ask-user",
    // Consulted before the modes so even bypassPermissions cannot disarm the
    // runaway-loop protection.
    "doom",
    // A credential-path write is denied in every mode, bypass included.
    "credential-path",
    "local-context",
    "plan-mode-emulated",
    "dont-ask",
    // An attested sandbox placement runs its own tools without asking.
    "sandbox",
    // "auto" is not special-cased: it asks, and the renderer's Layer-B
    // auto-mode runner answers instead of a human (ADR-0041).
    "bypass",
    "grants",
    "approval-channel",
  ],
  confinementErrors: "ignore",
  acceptsEdit(toolName) {
    const { server, bare } = splitToolName(toolName)
    return (
      (server === BUILTIN_SERVER_NAME && ACCEPT_EDITS_TOOL_NAMES.has(bare)) ||
      (server === PLUGIN_TOOLS_SERVER_NAME && ACCEPT_EDITS_PLUGIN_TOOL_NAMES.has(bare))
    )
  },
}

/** The error a denied call throws; a sandbox-scope refusal rethrows its own error. */
function denialError(reason: DenyReason, toolName: string): unknown {
  switch (reason.code) {
    case "interrupted":
      return new Error(`denied: tool call interrupted: ${toolName}`)
    case "input-pii":
      return new Error("tool input blocked by the PII gate")
    case "ruleset":
      return new Error(`denied by permission ruleset: ${toolName}`)
    case "sandbox-scope":
      return reason.error
    case "plan-mode":
      return new Error(`plan mode: tool "${toolName}" is not permitted (read-only tools only)`)
    case "credential-path":
      return new Error(
        `denied: "${toolName}" resolves into a protected credential path (workspace confinement)`
      )
    case "dont-ask":
      return new Error(
        `dontAsk mode: tool "${toolName}" is not pre-approved (no allow rule), so it was denied without prompting. Proceed without it, or ask the user to add an allow rule or switch permission modes.`
      )
    case "no-approval-channel":
      // Headless callers that need more opt in explicitly with
      // bypassPermissions, a suppress entry, an always-allow grant or an allow
      // rule; the ladder has already tried all of them.
      return new Error(
        `denied: no approval channel to authorize "${toolName}" — set bypassPermissions or an allow rule to run tools in a headless context`
      )
    case "profile":
      return new Error(profileDenialMessage(toolName, reason.cls))
  }
}

export interface ToolPermissionGateOptions {
  emit?: ((frame: Record<string, unknown>) => void) | undefined
  sessionId?: string | undefined
  pendingApprovals?: Map<string, PendingApproval> | undefined
  sendOptions?: PermissionSendOptions | undefined
  doomGuard?: Pick<DoomLoopGuard, "check"> | null | undefined
  /** The Host channel the workspace trust check asks (../workspace-trust.ts). */
  hostRpc?: Pick<HostRpcClient, "call"> | null | undefined
  /** The session's settings.json `PreToolUse` hooks, run before the ladder decides. */
  lifecycleHooks?: Pick<ToolLifecycleHooks, "preToolUse"> | null | undefined
}

export type ToolPermissionGate = (
  toolName: string,
  input: unknown,
  signal?: AbortSignal,
  validateInput?: (input: unknown) => unknown,
  meta?: {
    title?: string
    description?: string
    annotations?: {
      title?: string
      readOnlyHint?: boolean
      destructiveHint?: boolean
      idempotentHint?: boolean
      openWorldHint?: boolean
    }
  }
) => Promise<unknown>

export type SessionToolPermissionGate = ToolPermissionGate & {
  /** Check whether the ladder could admit a request. Execution still runs the full gate. */
  canRequest(toolName: string, input: unknown): boolean
}

/**
 * Build the gate for one session. `toolName` is the namespaced form
 * (`mcp__<server>__<name>`) so it matches the suppress list, ruleset globs and
 * always-allow grants. `signal` is the step's abort signal: it settles a
 * pending approval as denied so a renderer that never answers cannot hang the
 * `streamText` leg.
 *
 * The permission mode, confinement, sandbox scope, cwd and the approval TTL
 * are read on every call, so a `claude_set_mode` or a later turn's TTL takes
 * effect on the next tool call. The ruleset and the grant lists are the ones
 * the session started with.
 *
 * Workspace trust is asked of the Host on every mutating call, before the
 * ladder and again after an approval (a revocation can land while a person
 * decides): an untrusted folder denies whatever mode or grant says.
 */
export function createToolPermissionGate({
  emit,
  sessionId,
  pendingApprovals,
  sendOptions,
  doomGuard,
  hostRpc,
  lifecycleHooks,
}: ToolPermissionGateOptions): SessionToolPermissionGate {
  const trustGate = createWorkspaceTrustGate({ hostRpc, sendOptions })
  const ruleset = sendOptions?.permissionRuleset
  const suppress = Array.isArray(sendOptions?.suppressApprovalForTools)
    ? (sendOptions.suppressApprovalForTools as unknown[])
    : null
  const alwaysAllow = Array.isArray(sendOptions?.alwaysAllowTools)
    ? (sendOptions.alwaysAllowTools as unknown[])
    : null
  const approvals = pendingApprovals instanceof Map ? pendingApprovals : null
  const canPrompt = typeof emit === "function" && approvals !== null
  // Plugin-declared filesystem access classes + path params, so a cliTool or
  // `registerTool` entry that declared `access` gets the same confinement
  // classification the built-in read/write sets get.
  const pluginAccess = buildPluginAccessMap(sendOptions?.pluginTools)
  // Plugin tools that declared `requiresApproval`: asked on every call.
  const perCallApproval = buildPerCallApprovalSet(sendOptions?.pluginTools)
  const approvalRequired = buildApprovalRequiredSet(sendOptions?.pluginTools)
  const sandboxView = hasBoundSandboxTool(sendOptions, "sandbox_text_editor")
  if (sandboxView && approvalRequired.has("sandbox_text_editor")) {
    // The first-party manifest asks for consent even for a read-only view.
    perCallApproval.add("sandbox_text_editor")
  }
  // The unattended permission profile (ADR-0224 A7). Read once like the
  // ruleset: it is fixed for the run that carries it.
  const profile = readPermissionProfile(sendOptions?.permissionProfile)
  const pluginClasses = profile
    ? buildPluginClassIndex(sendOptions?.pluginTools)
    : EMPTY_PLUGIN_CLASS_INDEX
  const sandboxAttested = readSandboxAttested(sendOptions?.sandboxAttestation)
  // Outbound tools (ADR-0239), fixed for the session like the ruleset.
  const explicitTools = readExplicitToolPolicy(
    sendOptions?.alwaysExplicitTools,
    sendOptions?.alwaysExplicitToolsMode,
    sendOptions?.alwaysExplicitGithubWritesMode,
    sendOptions?.alwaysExplicitGithubTools
  )

  if (sendOptions) personalEgressState(sendOptions)
  const policy = () => ({
    mode: sendOptions?.permissionMode,
    ruleset,
    suppress,
    alwaysAllow,
    confinement: sendOptions?.confinement,
    sandboxScope: sendOptions?.builtinProcessSandbox,
    cwd: sendOptions?.cwd,
    pluginAccess,
    perCallApproval,
    toolPermissionRules: sendOptions?.toolPermissionRules,
    mcpToolAllowlist: sendOptions?.mcpToolAllowlist,
    disallowedMcpToolPatterns: sendOptions?.disallowedMcpToolPatterns,
    profile,
    pluginClasses,
    sandboxAttested,
    sandboxView,
    explicitTools,
  })
  const gate: ToolPermissionGate = async (toolName, input, signal, validateInput, meta) => {
    if (personalToolDenied(toolName, sendOptions ?? {})) throw new Error(PERSONAL_EGRESS_DENIAL)
    // No Host channel, no trust check, and no extra tick before the call runs.
    if (trustGate) {
      const untrusted = await trustGate.denial(toolName)
      if (untrusted) throw new Error(untrusted)
    }
    const call = (effectiveInput = input) => ({
      toolName,
      input: effectiveInput,
      signal,
      doomGuard,
      canPrompt,
      policy: policy(),
    })
    // The settings.json PreToolUse hooks speak first, as on the Agent SDK rail:
    // a deny ends the call, a rewrite is what the ladder judges, and an allow
    // or ask steers only the prompt step below.
    let candidate = input
    let hookPermission: PreToolHookVerdict["permission"]
    let hookContext: string | undefined
    if (lifecycleHooks) {
      const hooked = await lifecycleHooks.preToolUse({ toolName, input }, signal)
      if (hooked.deny !== undefined) throw new Error(`hook denied: ${hooked.deny}`)
      if (hooked.updatedInput !== undefined) {
        candidate = validateInput ? validateInput(hooked.updatedInput) : hooked.updatedInput
      }
      hookPermission = hooked.permission
      hookContext = hooked.additionalContext
    }
    // The context reaches the model with the result of the call it was given for.
    const resolved = (effective: unknown) => {
      if (hookContext) attachPreToolContext(effective, hookContext)
      return effective
    }
    const outcome = decidePermission(AI_SDK_RAIL, call(candidate))
    if (outcome.kind === "deny") throw denialError(outcome.reason, toolName)
    if (outcome.kind === "allow" && hookPermission !== "ask") {
      // Shadow mode: the call runs as before, and the host hears about it.
      if (explicitToolObserved(toolName, explicitTools, candidate) && typeof emit === "function") {
        emit(explicitToolAllowedFrame(sessionId, toolName, candidate))
      }
      return resolved(candidate)
    }
    // A hook asked for approval of a call the ladder would have let through:
    // it needs someone to ask, and without one it does not run.
    if (outcome.kind === "allow" && !canPrompt) {
      throw new Error(`hook asked for approval of ${toolName}, and this run cannot ask anyone`)
    }
    // Only an ask is left — the ladder's (it only asks when both the emitter
    // and the pending map exist) or a hook's.
    const requestId = randomUUID()
    const verdict = profileVerdict(profile, toolName, pluginClasses)
    const alwaysAsk =
      verdict.kind === "always-ask" ||
      toolPermissionDecision(toolName, sendOptions?.toolPermissionRules) === "ask" ||
      explicitToolMustAsk(toolName, explicitTools, candidate)
    // A hook's allow answers an ordinary ask, never one the person must answer
    // themselves: an always-ask profile or rule, an outbound tool (ADR-0239), a
    // plugin tool that asks on every call.
    if (
      outcome.kind === "ask" &&
      hookPermission === "allow" &&
      !alwaysAsk &&
      !requiresPerCallApproval(toolName, perCallApproval)
    ) {
      return resolved(candidate)
    }
    const permissionClass = requestPermissionClass(
      verdict,
      profile,
      toolName,
      pluginClasses,
      explicitTools,
      candidate
    )
    emit!({
      type: "permission_request",
      sessionId,
      requestId,
      toolName,
      displayName: meta?.title?.trim() || toolName,
      ...(meta?.title?.trim() ? { title: meta.title.trim() } : {}),
      ...(meta?.description?.trim() ? { description: meta.description.trim() } : {}),
      ...(meta?.annotations ? { toolAnnotations: meta.annotations } : {}),
      input: candidate,
      ...(requiresPerCallApproval(toolName, approvalRequired) ? { requiresApproval: true } : {}),
      ...(alwaysAsk || requiresPerCallApproval(toolName, perCallApproval)
        ? { requiresPerCallApproval: true, suppressAlwaysAllowRule: true, defaultToNo: true }
        : {}),
      ...(permissionClass ? { permissionClass } : {}),
      ...(sendOptions!.remoteExecutionContext
        ? { remoteExecutionContext: sendOptions!.remoteExecutionContext }
        : {}),
    })
    // The original input rides along so an approved-unmodified call resolves
    // with a concrete `updatedInput`, as on the Agent SDK rail.
    const decision = await awaitApproval({
      pendingApprovals: approvals!,
      requestId,
      entry: {
        input: candidate,
        ...(alwaysAsk || requiresPerCallApproval(toolName, perCallApproval)
          ? { suppressAlwaysAllowRule: true }
          : {}),
      },
      signal,
      // Read per ask, not once: a session's gate outlives its first turn, and
      // each turn stamps its own TTL on the shared options (`approvalTtlMs`).
      ttlMs: readApprovalTtlMs(sendOptions?.approvalTtlMs),
      // The step's abort removes the waiter before any drain sees it; without
      // this the card that asked never learns its ask is gone.
      onAbort: () =>
        emit!({ type: "permission_interrupted", sessionId, requestId, reason: "aborted" }),
      onTimeout: () =>
        emit!({ type: "permission_interrupted", sessionId, requestId, reason: "timeout" }),
    })
    if (decision && decision.behavior === "deny") {
      throw new Error((decision.message as string | undefined) ?? `denied: ${toolName}`)
    }
    const updated =
      decision && decision.updatedInput !== undefined ? decision.updatedInput : candidate
    if (personalToolDenied(toolName, sendOptions ?? {})) throw new Error(PERSONAL_EGRESS_DENIAL)
    if (trustGate) {
      const revoked = await trustGate.denial(toolName)
      if (revoked) throw new Error(revoked)
    }
    const effective = validateInput ? validateInput(updated) : updated
    // Approval cannot grant authority over a rewritten target. Do not climb
    // the approval/doom steps again: only this rail's mandatory denials are
    // re-evaluated (it has no input-PII step, so none is added here).
    const reason = firstHardDenial(
      AI_SDK_RAIL,
      [
        "interrupted",
        "ruleset",
        "sandbox-scope",
        "credential-path",
        "profile",
        "plan-mode-emulated",
      ],
      call(effective)
    )
    if (reason) throw denialError(reason, toolName)
    return resolved(effective)
  }

  return Object.assign(gate, {
    canRequest(toolName: string, input: unknown) {
      if (personalToolDenied(toolName, sendOptions ?? {})) return false
      // A prospective read never prompts, invokes hooks or counts as a repeated call.
      const decision = decidePermission(AI_SDK_RAIL, {
        toolName,
        input,
        canPrompt,
        policy: policy(),
      })
      return decision.kind !== "deny"
    },
  })
}

/** A host fallback is not a sandbox binding. Ambiguous tool ownership also fails closed. */
export function hasBoundSandboxTool(
  options: PermissionSendOptions | undefined,
  name: string
): boolean {
  if (
    options?.engineMode !== "minimal" ||
    typeof options.sandboxRuntimeRef !== "string" ||
    !/^sandbox-runtime:\S+$/.test(options.sandboxRuntimeRef) ||
    options.sandboxRuntimeRef === "sandbox-runtime:host-default" ||
    !Array.isArray(options.pluginTools)
  )
    return false
  const owners = options.pluginTools.filter((entry) => entry?.name === name)
  return owners.length === 1 && owners[0]?.pluginId === SANDBOXED_TOOLS_PLUGIN_ID
}
