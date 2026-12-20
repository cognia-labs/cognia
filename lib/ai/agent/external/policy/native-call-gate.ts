/**
 * Workspace Trust and outbound authorization for an external agent's own
 * tool calls (ADR-0268 §8; ADR-0040, ADR-0239).
 *
 * On the Claude Code rail both run inside the sidecar's PreToolUse gate, so a
 * call is checked whatever mode the session is in. An external agent (Codex,
 * an ACP agent, Pi) runs its native tools in its own process. Two things keep
 * them to the same rules:
 *
 * - {@link resolveExternalTurnPermission} decides the mode a turn hands the
 *   agent. A restricted workspace runs read-only (`plan`), as Restricted Mode
 *   does on the Claude Code rail. When outbound authorization is enforced,
 *   full access is held at `acceptEdits` so the agent's commands come back to
 *   ask instead of running unseen.
 * - {@link gateExternalNativeCall} checks every request the agent does ask
 *   about before a person sees it: a mutating call in a restricted workspace
 *   is denied, and an outbound call (a `gh` write, a message send) goes
 *   through the same outbound planner as the Claude Code rail.
 */

import {
  meetPermissionMode,
  type PermissionMode,
  type ProtocolPermissionMode,
} from "@cognia/agent-contracts/permission-lattice"
import type { ExternalAgentCapabilityProfileV1 } from "@cognia/agent-config-types/external-agent-capability"
import type { PendingApproval } from "@cognia/agent-config-types"
import type {
  AcpCapabilities,
  AcpPermissionRequest,
  ExternalAgentProtocol,
} from "@cognia/plugin-contract/types/agent/external-agent"
import type {
  OutboundAsk,
  OutboundToolCallRequest,
} from "@/lib/policy/action-review/plan-tool-call"
import {
  attestsExternalPermissionMode,
  type PermissionBoundExternalExecutionOptions,
} from "./permission-ceiling"

export interface ExternalTurnPermissionInput {
  /** The session's permission chip; absent when the session never chose one. */
  sessionMode: PermissionMode | undefined
  protocol: ExternalAgentProtocol
  capabilities: AcpCapabilities | undefined
  profile: ExternalAgentCapabilityProfileV1 | undefined
  /** The Host restricts a root of the session's workspace. */
  workspaceRestricted: boolean
  /** `agentPermissions.outboundAuthorization` is `enforce`, not shadow. */
  outboundEnforced: boolean
}

/**
 * The mode and hard ceiling one external turn runs under, or `undefined` to
 * leave the agent on its configured default (a session with no mode on an
 * adapter that cannot attest one).
 *
 * `auto` reaches the agent as `default`: the reviewer answers its asks here,
 * in the renderer, not in the agent. `plan` is always handed over, because a
 * read-only turn is a hard ceiling the adapter must apply even when it cannot
 * attest other modes.
 */
export function resolveExternalTurnPermission(
  input: ExternalTurnPermissionInput
): PermissionBoundExternalExecutionOptions | undefined {
  let mode: ProtocolPermissionMode | undefined =
    input.sessionMode === "auto" ? "default" : input.sessionMode
  if (input.workspaceRestricted) mode = meetPermissionMode(mode ?? "default", "plan")
  if (mode === undefined) return undefined
  if (input.outboundEnforced) mode = meetPermissionMode(mode, "acceptEdits")
  const protocolMode = mode
  if (
    protocolMode !== "plan" &&
    !attestsExternalPermissionMode(input.protocol, input.capabilities, protocolMode, input.profile)
  ) {
    return undefined
  }
  return { permissionMode: protocolMode, permissionCeiling: { permissionMode: protocolMode } }
}

/** Request kinds and tool categories that change the workspace or run a process. */
const MUTATING = new Set([
  "execute",
  "edit",
  "file_write",
  "write",
  "delete",
  "move",
  "rename",
  "patch",
])

/** Whether an external agent's request would change the workspace or run something. */
export function externalRequestMutates(request: AcpPermissionRequest): boolean {
  const kind = typeof request.kind === "string" ? request.kind.toLowerCase() : ""
  const category = request.toolInfo?.category?.toLowerCase() ?? ""
  return MUTATING.has(kind) || MUTATING.has(category)
}

/**
 * The call in the outbound planner's vocabulary: a shell command, whatever the
 * agent named its shell tool (`shell` for Codex, `Bash` over ACP, `bash` for
 * Pi), is a `Bash` call so a `gh` write in it is recognised; any other tool
 * keeps its own name and raw input.
 */
export function outboundCallOfExternalRequest(request: AcpPermissionRequest): {
  toolName: string
  input: unknown
} {
  const raw = (request.rawInput ?? {}) as Record<string, unknown>
  const command = raw.command
  const shellCommand =
    typeof command === "string"
      ? command
      : Array.isArray(command) && command.every((part) => typeof part === "string")
        ? command.join(" ")
        : undefined
  const executes =
    String(request.kind ?? "").toLowerCase() === "execute" ||
    request.toolInfo?.category?.toLowerCase() === "execute"
  if (executes && shellCommand !== undefined) {
    return { toolName: "Bash", input: { command: shellCommand } }
  }
  return { toolName: request.toolInfo?.name ?? "unknown", input: request.rawInput }
}

export type ExternalNativeCallVerdict =
  /** Answered without a person: the policy allowed or denied it. */
  | { kind: "answered" }
  /** Denied because the workspace is restricted. */
  | { kind: "denied"; reason: "workspace_restricted" }
  /** A person decides; these fields go on the card. */
  | {
      kind: "ask"
      fields: Pick<
        PendingApproval,
        "outbound" | "suppressAlwaysAllowRule" | "requiresPerCallApproval"
      >
    }

export interface ExternalNativeCallGateInput {
  /** The card {@link registerExternalApproval} built for the request. */
  approval: PendingApproval
  request: AcpPermissionRequest
  workspaceRestricted: boolean
  /** Nobody is watching the chat the request belongs to. */
  unattended: boolean
  executionRunId?: string
}

export interface ExternalNativeCallGateDeps {
  /** Answer the agent wherever it runs (`deliverExternalApproval`). */
  deliver: (requestId: string, decision: "allow" | "deny") => Promise<boolean>
  /** The outbound planner (`planOutboundAsk`). */
  planOutbound: (
    request: OutboundToolCallRequest,
    options: { unattended: boolean; executionRunId?: string },
    approve: (decision: "allow" | "deny") => Promise<void>
  ) => Promise<OutboundAsk | null>
}

export async function gateExternalNativeCall(
  input: ExternalNativeCallGateInput,
  deps: ExternalNativeCallGateDeps
): Promise<ExternalNativeCallVerdict> {
  const { approval, request } = input
  if (input.workspaceRestricted && externalRequestMutates(request)) {
    await deps.deliver(approval.requestId, "deny")
    return { kind: "denied", reason: "workspace_restricted" }
  }
  const call = outboundCallOfExternalRequest(request)
  const outbound = await deps.planOutbound(
    {
      sessionId: approval.sessionId,
      requestId: approval.requestId,
      toolName: call.toolName,
      input: call.input,
      ...(approval.toolUseID ? { toolUseID: approval.toolUseID } : {}),
    },
    {
      unattended: input.unattended,
      ...(input.executionRunId ? { executionRunId: input.executionRunId } : {}),
    },
    async (decision) => {
      await deps.deliver(approval.requestId, decision)
    }
  )
  if (outbound?.answered) return { kind: "answered" }
  const personOnly = outbound?.personOnly === true
  return {
    kind: "ask",
    fields: {
      ...(outbound?.review ? { outbound: outbound.review } : {}),
      ...(personOnly ? { suppressAlwaysAllowRule: true, requiresPerCallApproval: true } : {}),
    },
  }
}
