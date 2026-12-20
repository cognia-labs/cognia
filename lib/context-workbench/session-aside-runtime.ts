import type { ChatSession } from "@cognia/agent-config-types"
import type {
  AcpCapabilities,
  ExternalAgentProtocol,
} from "@cognia/plugin-contract/types/agent/external-agent"
import type { ExternalAgentCapabilityProfileV1 } from "@cognia/agent-config-types/external-agent-capability"
import {
  builtinRuntimeRef,
  type AgentRuntimeRef,
  type BuiltinRuntimeRef,
} from "@/lib/ai/agent/runtime-catalog/types"
import { deriveExternalSessionPermission } from "@/lib/ai/agent/external/policy/permission-cascade"
import type { AgentPermissionCeiling } from "@cognia/plugin-contract/types/agent/permission-ceiling"
import {
  attestsExternalPermissionMode,
  hasUnsupportedExternalPermissionDimensions,
} from "@/lib/ai/agent/external/policy/permission-ceiling"
import { buildDeclaredCapabilityProfile } from "@/lib/ai/agent/external/capability/capability-profile"

export interface AsideExternalRuntime {
  protocol: ExternalAgentProtocol
  capabilities?: AcpCapabilities
  capabilityProfile?: ExternalAgentCapabilityProfileV1
}

export interface SessionAsideRuntimeInput {
  session: ChatSession
  parentRuntimeRef: AgentRuntimeRef
  external?: AsideExternalRuntime
  parentPermission?: AgentPermissionCeiling
  /** Router/Fusion and other non-direct compositions use Cognia's resolver. */
  forceBuiltin?: boolean
  /**
   * The builtin lane an external parent's aside falls back to: the device's
   * builtin pick. Claude Code when absent. A builtin parent keeps its own.
   */
  builtinFallback?: BuiltinRuntimeRef
}

/** One routing decision shared by the send resolver and the side-chat indicator. */
export function resolveSessionAsideRuntime(input: SessionAsideRuntimeInput): {
  runtimeRef: AgentRuntimeRef
  readOnly: boolean
  usesBuiltinFallback: boolean
  fallbackReason?: "read-only-unattested" | "permission-unattested" | "non-direct"
  permissionCeiling: AgentPermissionCeiling
} {
  const requestedReadOnly = input.session.asideWriteAccess !== true
  const permissionCeiling = deriveExternalSessionPermission(
    deriveExternalSessionPermission(input.parentPermission ?? {}, {
      // The classifier-backed built-in mode has no external equivalent.
      permissionMode:
        input.session.permissionMode === "auto" ? "default" : input.session.permissionMode,
    }),
    requestedReadOnly ? { permissionMode: "plan" } : undefined
  )
  const readOnly = permissionCeiling.permissionMode === "plan"
  const needsPlan = permissionCeiling.permissionMode === "plan"
  const externalPlanAttested =
    input.parentRuntimeRef.kind === "external" &&
    input.external !== undefined &&
    attestsExternalPermissionMode(
      input.external.protocol,
      input.external.capabilities,
      "plan",
      input.external.capabilityProfile
    )
  const fallbackReason = input.forceBuiltin
    ? "non-direct"
    : input.parentRuntimeRef.kind !== "builtin" &&
        hasUnsupportedExternalPermissionDimensions(permissionCeiling)
      ? "permission-unattested"
      : input.parentRuntimeRef.kind !== "builtin" && needsPlan && !externalPlanAttested
        ? "read-only-unattested"
        : undefined
  const usesBuiltinFallback = input.parentRuntimeRef.kind !== "builtin" && Boolean(fallbackReason)
  return {
    runtimeRef:
      !fallbackReason || input.parentRuntimeRef.kind === "builtin"
        ? input.parentRuntimeRef
        : (input.builtinFallback ?? builtinRuntimeRef("claude-agent-sdk")),
    readOnly,
    usesBuiltinFallback,
    ...(fallbackReason ? { fallbackReason } : {}),
    permissionCeiling,
  }
}

/** Load negotiated facts without pulling the process manager into the panel's eager bundle. */
export async function resolveSessionAsideRuntimeWithAgent(
  input: Omit<SessionAsideRuntimeInput, "external">,
  loadExternal: (agentId: string) => Promise<AsideExternalRuntime | undefined> = async (
    agentId
  ) => {
    const { getExternalAgentManager } = await import("@/lib/ai/agent/external/manager")
    const agent = getExternalAgentManager().getAgent(agentId)
    return agent
      ? {
          protocol: agent.config.protocol,
          capabilities: agent.capabilities,
          capabilityProfile:
            getExternalAgentManager().getAgentCapabilityProfile(agentId) ??
            buildDeclaredCapabilityProfile({
              protocol: agent.config.protocol,
              presetId:
                typeof agent.config.metadata?.preset === "string"
                  ? agent.config.metadata.preset
                  : undefined,
              userDeclared: agent.config.declaredCapabilities,
            }),
        }
      : undefined
  }
) {
  const external =
    input.parentRuntimeRef.kind === "external"
      ? await loadExternal(input.parentRuntimeRef.agentId)
      : undefined
  return resolveSessionAsideRuntime({ ...input, external })
}
