// The Claude Agent SDK rail's `canUseTool` callback.
//
// The SDK enforces plan, dontAsk and bypassPermissions over its own native
// tools and only calls `canUseTool` for what it would ask about, so this rail
// climbs a shorter ladder than the ai-sdk one: the hard denials (plan mode
// only for the two Cognia servers), then `ask_user`, the doom guard and the
// grants. Approved input is re-checked against the hard denials, because the
// renderer may answer with a rewritten input.

import { randomUUID } from "node:crypto"
import type { HostRpcClient } from "../../platform/host-rpc.ts"
import { FenceDeniedError, type WorkerToolAdmission } from "../fence/admission.ts"
import { personalToolDenied, personalEgressState } from "../personal-egress.ts"
import { PERSONAL_EGRESS_DENIAL } from "@cognia/agent-contracts/personal-egress"

import { buildPluginAccessMap } from "../confinement/classify.ts"
import type { DoomLoopGuard } from "../doom-loop.ts"
import { BUILTIN_SERVER_NAME } from "../tool-catalog/catalog.ts"
import { PLUGIN_TOOLS_SERVER_NAME, qualifiedToolName } from "../tool-catalog/names.ts"
import { restorePluginToolName } from "../tool-catalog/plugin-aliases.ts"
import { createWorkspaceTrustGate } from "../workspace-trust.ts"
import { awaitApproval } from "./approval.ts"
import type { ApprovalAnswer, PendingApproval } from "./approval.ts"
import {
  buildPluginClassIndex,
  explicitToolAllowedFrame,
  explicitToolMustAsk,
  explicitToolObserved,
  isExplicitTool,
  profileDenialMessage,
  readApprovalTtlMs,
  readExplicitToolPolicy,
  readPermissionProfile,
  readSandboxAttested,
  profileVerdict,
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
import type {
  DenyReason,
  HardCheck,
  LadderPolicy,
  PermissionSendOptions,
  RailProfile,
} from "./ladder.ts"

/** Hard authority shared by `canUseTool`, approved-input re-checks and delegated approval. */
const HARD_CHECKS: readonly HardCheck[] = [
  "interrupted",
  "input-pii",
  "ruleset",
  "sandbox-scope",
  "plan-mode-cognia",
  "credential-path",
  // An unattended run's denied classes (ADR-0224). The SDK's own bypass
  // never reaches here, so ./../../runtimes/claude-agent-sdk/profile-hooks.ts
  // enforces the same profile ahead of the SDK's modes.
  "profile",
]

/**
 * The file-edit tools this rail's `acceptEdits` approves. The SDK's native
 * `acceptEdits` covers its own Write/Edit family; these are the Cognia
 * built-ins, the first-party sandbox editors and the lightweight SSH
 * workspace's file write (the remote stand-in for a local edit) it does not
 * know about.
 */
const ACCEPT_EDITS_TOOLS: ReadonlySet<string> = new Set([
  ...["directory_create", "file_copy", "file_move", "file_rename"].map((name) =>
    qualifiedToolName(BUILTIN_SERVER_NAME, name)
  ),
  ...["sandbox_write", "sandbox_edit", "sandbox_text_editor", "ssh_workspace_write"].map((name) =>
    qualifiedToolName(PLUGIN_TOOLS_SERVER_NAME, name)
  ),
])

export const CLAUDE_AGENT_SDK_RAIL: RailProfile = {
  steps: [
    ...HARD_CHECKS,
    // `ask_user` is the user interaction itself; each call is human-gated, so
    // it passes ahead of even the doom-loop guard.
    "ask-user",
    // The Nth identical call must round-trip through the user even when a
    // grant or ruleset would allow it silently.
    "doom",
    // An attested sandbox placement runs its own tools without asking
    // (ADR-0224); a doomed repeat still asks.
    "sandbox",
    "grants",
  ],
  confinementErrors: "throw",
  acceptsEdit: (toolName) => ACCEPT_EDITS_TOOLS.has(toolName),
}

/** Code calls do not pass through the SDK's permission-mode preflight. */
const CLAUDE_NESTED_TOOL_RAIL: RailProfile = {
  ...CLAUDE_AGENT_SDK_RAIL,
  dontAskAllowsReadOnly: false,
  steps: [
    ...HARD_CHECKS,
    "ask-user",
    "doom",
    "plan-mode-emulated",
    "dont-ask",
    "sandbox",
    "bypass",
    "grants",
  ],
}

/** Every option read live: a `claude_set_mode` lands on the next call. */
function livePolicy(sendOptions: PermissionSendOptions): LadderPolicy {
  return {
    mode: sendOptions.permissionMode,
    ruleset: sendOptions.permissionRuleset,
    suppress: Array.isArray(sendOptions.suppressApprovalForTools)
      ? (sendOptions.suppressApprovalForTools as unknown[])
      : null,
    alwaysAllow: Array.isArray(sendOptions.alwaysAllowTools)
      ? (sendOptions.alwaysAllowTools as unknown[])
      : null,
    confinement: sendOptions.confinement,
    sandboxScope: sendOptions.builtinProcessSandbox,
    cwd: sendOptions.cwd,
    pluginAccess: buildPluginAccessMap(sendOptions.pluginTools),
    perCallApproval: buildPerCallApprovalSet(sendOptions.pluginTools),
    toolPermissionRules: sendOptions.toolPermissionRules,
    mcpToolAllowlist: sendOptions.mcpToolAllowlist,
    disallowedMcpToolPatterns: sendOptions.disallowedMcpToolPatterns,
    profile: readPermissionProfile(sendOptions.permissionProfile),
    pluginClasses: buildPluginClassIndex(sendOptions.pluginTools),
    sandboxAttested: readSandboxAttested(sendOptions.sandboxAttestation),
    explicitTools: readExplicitToolPolicy(
      sendOptions.alwaysExplicitTools,
      sendOptions.alwaysExplicitToolsMode,
      sendOptions.alwaysExplicitGithubWritesMode,
      sendOptions.alwaysExplicitGithubTools
    ),
  }
}

function renderDenial(reason: DenyReason, toolName: string): string {
  switch (reason.code) {
    case "interrupted":
      return "tool call interrupted"
    case "input-pii":
      return "tool input blocked by the PII gate"
    case "ruleset":
      return "denied by permission ruleset"
    case "sandbox-scope": {
      const error = reason.error as { message?: unknown } | null | undefined
      return String(error?.message ?? error)
    }
    case "plan-mode":
      return `plan mode: tool "${toolName}" is not permitted (read-only tools only)`
    case "credential-path":
      return "denied: path escapes the workspace into a protected credential location"
    // Not steps of this rail: the SDK enforces dontAsk itself (a per-call
    // tool is refused below as defence in depth), and a `canUseTool` call
    // always has the renderer to ask.
    case "dont-ask":
      return `dontAsk mode: tool "${toolName}" is not pre-approved`
    case "no-approval-channel":
      return `denied: no approval channel to authorize "${toolName}"`
    case "profile":
      return profileDenialMessage(toolName, reason.cls)
  }
}

/**
 * Why the hard authority refuses this call, or undefined. The same checks
 * gate normal approvals, the renderer's rewritten input and the SDK's
 * delegated permission tool.
 */
export function anthropicToolDenial(
  sendOptions: PermissionSendOptions,
  toolName: string,
  input: unknown,
  signal?: AbortSignal | null,
  nativeRegistry: readonly string[] = []
): string | undefined {
  if (personalToolDenied(toolName, sendOptions, nativeRegistry)) return PERSONAL_EGRESS_DENIAL
  const reason = firstHardDenial(CLAUDE_AGENT_SDK_RAIL, HARD_CHECKS, {
    toolName,
    input,
    signal,
    canPrompt: true,
    policy: livePolicy(sendOptions),
  })
  return reason && renderDenial(reason, toolName)
}

/** The permission-relevant slice of the Agent SDK's `canUseTool` options. */
export interface CanUseToolContext {
  /** Reproduce the SDK preflight for a host-brokered nested Code call. */
  sdkPreflight?: boolean
  sdkPreapproved?: boolean
  /** Nested Code calls parse approval rewrites before the authority re-check. */
  validateInput?: ((input: unknown) => unknown) | undefined
  requiresInteraction?: boolean
  signal?: AbortSignal
  toolUseID?: string
  title?: unknown
  displayName?: unknown
  description?: unknown
  blockedPath?: unknown
  decisionReason?: unknown
  suggestions?: unknown
  defaultToNo?: unknown
  suppressAlwaysAllowRule?: unknown
  /** SDK-supplied MCP server provenance (`{ name, source }`); authoritative over prefixes. */
  mcpServer?: { name?: string; source?: string }
  /** True when `askWhenAutoModeCannotCheck` fell back to `canUseTool`. */
  autoModeUnchecked?: boolean
}

export interface AnthropicCanUseToolOptions {
  /** From the installed engine. Shared policy code cannot load the optional SDK at Host startup. */
  nativeRegistry?: readonly string[]
  sendOptions: PermissionSendOptions
  sessionId: string
  emit: (frame: Record<string, unknown>) => void
  log: (level: "info" | "warn" | "error", message: string) => void
  pendingApprovals: Map<string, PendingApproval>
  pluginToolNameAliases: ReadonlyMap<string, string> | null | undefined
  doomGuard: Pick<DoomLoopGuard, "check">
  /**
   * Tool-use ids a person already approved in the profile PreToolUse hook
   * (`runtimes/claude-agent-sdk/profile-hooks.ts`). Each is honoured once.
   */
  profileApprovals?: Set<string>
  /**
   * Tool-use ids of always-explicit calls this callback already allowed or
   * reported (ADR-0239). The profile hook's PostToolUse reports a listed call
   * the SDK ran without consulting `canUseTool`, and skips the ones here.
   */
  explicitSeen?: Set<string>
  workerToolAdmission?: WorkerToolAdmission | undefined
  /** The Host channel the workspace trust check asks (../workspace-trust.ts). */
  hostRpc?: Pick<HostRpcClient, "call"> | null | undefined
}

/**
 * The Agent SDK `canUseTool` callback, as a standalone factory so the whole
 * permission path — ruleset, confinement, plugin-access classification, plan
 * mode, doom guard, approval round-trip — is testable without a live
 * `query()`.
 */
export function createAnthropicCanUseTool({
  nativeRegistry = [],
  sendOptions,
  sessionId,
  emit,
  log,
  pendingApprovals,
  pluginToolNameAliases,
  doomGuard,
  profileApprovals,
  explicitSeen,
  workerToolAdmission,
  hostRpc,
}: AnthropicCanUseToolOptions): (
  modelToolName: string,
  input: Record<string, unknown>,
  ctx: CanUseToolContext
) => Promise<ApprovalAnswer> {
  personalEgressState(sendOptions)
  // Verbose canUseTool tracing (shares the host's COGNIA_SIDECAR_VERBOSE gate).
  // Surfaces as frontend `log` events so a tool-call hang can be diagnosed
  // without stderr access.
  const verbose =
    process.env.COGNIA_SIDECAR_VERBOSE === "1" || process.env.COGNIA_SIDECAR_VERBOSE === "true"

  const authorize = (
    modelToolName: string,
    input: Record<string, unknown>,
    ctx: CanUseToolContext
  ): Promise<ApprovalAnswer> => {
    if (personalToolDenied(modelToolName, sendOptions, nativeRegistry))
      return Promise.resolve({
        behavior: "deny",
        message: PERSONAL_EGRESS_DENIAL,
        decisionClassification: "config",
      })
    // The profile hook already asked a person about this very call and was
    // answered; the SDK consulting us afterwards must not ask again.
    if (ctx?.toolUseID && profileApprovals?.delete(ctx.toolUseID)) {
      return Promise.resolve({ behavior: "allow", updatedInput: input })
    }
    // Everything below (ruleset, plan-mode policy, suppress and always-allow
    // lists, the permission request the renderer answers) keys on the
    // original plugin tool name, not the one the SDK just called it by.
    const toolName = restorePluginToolName(
      pluginToolNameAliases,
      PLUGIN_TOOLS_SERVER_NAME,
      modelToolName
    )
    const policy = livePolicy(sendOptions)
    if (ctx.sdkPreflight && ctx.sdkPreapproved) {
      policy.alwaysAllow = [...(policy.alwaysAllow ?? []), toolName]
    }
    const outcome = decidePermission(
      ctx.sdkPreflight ? CLAUDE_NESTED_TOOL_RAIL : CLAUDE_AGENT_SDK_RAIL,
      {
        toolName,
        input,
        signal: ctx?.signal,
        doomGuard,
        canPrompt: true,
        requiresInteraction: ctx.requiresInteraction,
        policy,
      }
    )
    if (outcome.kind === "deny") {
      return Promise.resolve({
        behavior: "deny",
        message: renderDenial(outcome.reason, toolName),
        decisionClassification: "config",
      })
    }
    if (outcome.kind === "allow") {
      if (explicitToolObserved(toolName, policy.explicitTools, input)) {
        emit(explicitToolAllowedFrame(sessionId, toolName, input, ctx?.toolUseID))
        if (ctx?.toolUseID) explicitSeen?.add(ctx.toolUseID)
      }
      return Promise.resolve({
        behavior: "allow",
        updatedInput: input,
        decisionClassification: "config",
      })
    }

    const pluginClasses = policy.pluginClasses ?? buildPluginClassIndex(undefined)
    const profile = profileVerdict(policy.profile, toolName, pluginClasses)
    // An always-ask class is approved per call exactly like a per-call plugin
    // tool: never remembered, never turned into a standing rule.
    const perCall =
      ctx.requiresInteraction === true ||
      requiresPerCallApproval(toolName, buildPerCallApprovalSet(sendOptions.pluginTools)) ||
      toolPermissionDecision(toolName, sendOptions.toolPermissionRules) === "ask" ||
      profile.kind === "always-ask" ||
      explicitToolMustAsk(toolName, policy.explicitTools, input)
    const permissionClass = requestPermissionClass(
      profile,
      policy.profile,
      toolName,
      pluginClasses,
      policy.explicitTools,
      input
    )
    // The SDK enforces dontAsk before calling here, so this is defence in
    // depth: an approve-every-call tool is never asked about under dontAsk,
    // it is denied (ADR-0201).
    if (perCall && sendOptions.permissionMode === "dontAsk") {
      return Promise.resolve({
        behavior: "deny",
        message: renderDenial({ code: "dont-ask" }, toolName),
        decisionClassification: "config",
      })
    }
    // Declared `requiresApproval`: the auto-mode runner must defer to a human.
    const declared = requiresPerCallApproval(
      toolName,
      buildApprovalRequiredSet(sendOptions.pluginTools)
    )
    const requestId = randomUUID()
    // Boundary instrumentation (COGNIA_SIDECAR_VERBOSE=1): the Agent SDK path
    // forces a `canUseTool` round-trip for every gated tool, so when a turn
    // "hangs at the tool call" these three log lines localise the stall —
    // entry (the SDK called us), emit (the request left the sidecar), resolve
    // (the renderer answered). A missing "resolved" line means the round-trip
    // never came back (no dialog / swallowed approval).
    if (verbose) log("info", `[canUseTool] enter tool=${toolName} requestId=${requestId}`)
    emit({
      type: "permission_request",
      sessionId,
      requestId,
      toolUseID: ctx.toolUseID,
      toolName,
      input,
      ...(nativeRegistry.includes(modelToolName) && modelToolName === toolName
        ? { nativeTool: { engine: "claude-agent-sdk", name: modelToolName } }
        : {}),
      title: ctx.title,
      displayName: ctx.displayName,
      description: ctx.description,
      blockedPath: ctx.blockedPath,
      decisionReason: ctx.decisionReason,
      suggestions: ctx.suggestions,
      defaultToNo: perCall ? true : ctx.defaultToNo,
      // A per-call tool must not be turned into a standing grant.
      suppressAlwaysAllowRule: perCall ? true : ctx.suppressAlwaysAllowRule,
      ...(ctx.mcpServer ? { mcpServer: ctx.mcpServer } : {}),
      ...(ctx.autoModeUnchecked === true ? { autoModeUnchecked: true } : {}),
      ...(declared ? { requiresApproval: true } : {}),
      ...(perCall ? { requiresPerCallApproval: true } : {}),
      ...(permissionClass ? { permissionClass } : {}),
      ...(sendOptions.remoteExecutionContext
        ? { remoteExecutionContext: sendOptions.remoteExecutionContext }
        : {}),
    })
    if (verbose) {
      log("info", `[canUseTool] permission_request emitted tool=${toolName} requestId=${requestId}`)
    }
    return awaitApproval({
      pendingApprovals,
      requestId,
      // The original input comes back as `updatedInput` when the user approves
      // it unmodified — the SDK requires a record on an allow. `suggestions`
      // is kept for the same reason: an "always allow" must answer with the
      // SDK's OWN suggested permission updates, and this context is gone by
      // the time the renderer replies. Taking them from the reply instead
      // would let the renderer author permission rules.
      entry: {
        input,
        suggestions: ctx.suggestions,
        // A per-call tool's "always allow" must never persist the SDK's
        // suggested rule: a stored allow rule would let the SDK skip this
        // callback entirely on the next call (ADR-0201).
        suppressAlwaysAllowRule: perCall ? true : ctx.suppressAlwaysAllowRule,
      },
      signal: ctx.signal,
      // A distinct terminal: the renderer learns the waiter is gone and can
      // show "interrupted" instead of a silently vanishing prompt. The SDK
      // still gets its required deny.
      onAbort: () =>
        emit({ type: "permission_interrupted", sessionId, requestId, reason: "aborted" }),
      // An unattended run's host parks the request for a person; if nobody
      // (or no host) answers in time, the call is denied here.
      ttlMs: readApprovalTtlMs(sendOptions.approvalTtlMs),
      onTimeout: () =>
        emit({ type: "permission_interrupted", sessionId, requestId, reason: "timeout" }),
      review: (answer) => {
        if (verbose) {
          log(
            "info",
            `[canUseTool] resolved tool=${toolName} requestId=${requestId} behavior=${answer?.behavior ?? "?"}`
          )
        }
        if (answer?.behavior === "allow") {
          if (ctx.validateInput) {
            try {
              answer = { ...answer, updatedInput: ctx.validateInput(answer.updatedInput ?? input) }
            } catch (error) {
              return {
                behavior: "deny",
                message: error instanceof Error ? error.message : String(error),
              }
            }
          }
          const reason = anthropicToolDenial(
            sendOptions,
            toolName,
            answer.updatedInput ?? input,
            ctx?.signal,
            nativeRegistry
          )
          if (reason) return { behavior: "deny", message: reason, decisionClassification: "config" }
          // A person answered this call; it is no shortcut to report.
          if (ctx?.toolUseID && isExplicitTool(toolName, policy.explicitTools, input)) {
            explicitSeen?.add(ctx.toolUseID)
          }
        }
        return answer
      },
    })
  }
  // Workspace trust (ADR-0040, 2026-11-24 amendment, D08): the Host is asked
  // before the ladder and again once a call is allowed, since an approval can
  // wait while the folder is revoked. Top-level SDK calls are also checked by
  // the mandatory PreToolUse hook; this covers the nested calls `run_code`
  // brokers, which reach no hook.
  const trustGate = createWorkspaceTrustGate({ hostRpc, sendOptions })
  const trusted: typeof authorize = trustGate
    ? async (name, input, ctx) => {
        const toolName = restorePluginToolName(
          pluginToolNameAliases,
          PLUGIN_TOOLS_SERVER_NAME,
          name
        )
        const before = await trustGate.denial(toolName)
        if (before) return { behavior: "deny", message: before, decisionClassification: "config" }
        const answer = await authorize(name, input, ctx)
        if (answer.behavior !== "allow") return answer
        const after = await trustGate.denial(toolName)
        return after
          ? { behavior: "deny", message: after, decisionClassification: "config" }
          : answer
      }
    : authorize
  if (!workerToolAdmission) return trusted
  return async (name, input, ctx) => {
    const answer = await trusted(name, input, ctx)
    if (answer.behavior !== "allow") return answer
    try {
      // SDK 0.3.305 / CLI 2.1.305 runs PreToolUse before its permission
      // pipeline. Every allow (including a profile-hook approval handoff)
      // therefore needs fresh admission after any human wait.
      await workerToolAdmission.admit(name, ctx.toolUseID)
      workerToolAdmission.assertAllowed()
      return answer
    } catch (error) {
      if (!(error instanceof FenceDeniedError)) throw error
      return { behavior: "deny", message: error.message, interrupt: true }
    }
  }
}
