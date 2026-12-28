import type { AgentTeamConfig } from "@cognia/plugin-contract/types/agent/agent-team"
import type {
  AcpCapabilities,
  AcpPermissionMode,
} from "@cognia/plugin-contract/types/agent/external-agent"
export type SandboxTier = "os" | "microvm" | "container" | "cua-desktop"
import { clampSandboxPolicy } from "@/lib/sandbox/policy-bridge"
import { meetPermissionMode } from "@cognia/agent-contracts/permission-lattice"
import type { AgentPermissionCeiling } from "@cognia/plugin-contract/types/agent/permission-ceiling"
import type { EnvironmentChoice } from "@cognia/plugin-contract/types/project-environment"

/**
 * Host-internal extension of {@link AgentPermissionCeiling} that also carries
 * resolved sandbox isolation state (`sandboxEnabled`, `sandboxTier`,
 * `projectId`, `environment`) across nested subagent / squad / aside
 * boundaries so children can only tighten isolation, never escape it (AGT02).
 */
export interface ResolvedSessionCeiling extends AgentPermissionCeiling {
  sandboxEnabled?: boolean
  sandboxTier?: SandboxTier
  projectId?: string
  environment?: EnvironmentChoice
}

const SANDBOX_TIER_STRENGTH: Record<SandboxTier, number> = {
  os: 1,
  container: 2,
  microvm: 3,
  "cua-desktop": 4,
}

/** Monotonic sandbox tier clamp: never weaken isolation below `parent`. */
export function clampSandboxTier(
  parent: SandboxTier | undefined,
  child: SandboxTier | undefined
): SandboxTier | undefined {
  if (!parent) return child
  if (!child) return parent
  return SANDBOX_TIER_STRENGTH[child] >= SANDBOX_TIER_STRENGTH[parent] ? child : parent
}

/** An unset side imposes no ceiling; otherwise the lower of the two (ADR-0268 §8). */
function clampMode(
  parent: AcpPermissionMode | undefined,
  child: AcpPermissionMode | undefined
): AcpPermissionMode | undefined {
  return meetPermissionMode(parent, child)
}

function intersectAllow(
  parent: string[] | undefined,
  child: string[] | undefined
): string[] | undefined {
  if (parent && child) {
    const childSet = new Set(child)
    return parent.filter((tool) => childSet.has(tool))
  }
  return parent ?? child
}

function unionDeny(
  parent: string[] | undefined,
  child: string[] | undefined
): string[] | undefined {
  if (!parent && !child) return undefined
  return Array.from(new Set([...(parent ?? []), ...(child ?? [])]))
}

function intersectServers(
  parent: AgentPermissionCeiling["mcpServers"],
  child: AgentPermissionCeiling["mcpServers"]
): AgentPermissionCeiling["mcpServers"] {
  if (parent && child) {
    const childNames = new Set(child.map((s) => s.name))
    return parent.filter((s) => childNames.has(s.name))
  }
  return parent ?? child
}

/**
 * Compose a parent permission spec with an optional child spec, enforcing the
 * "child may only further-restrict" invariant across every dimension:
 * - `permissionMode` clamps down to the lesser-permissive of the two.
 * - `allowedTools` intersect (the child cannot widen the allow-list).
 * - `disallowedTools` union (a parent deny always cascades).
 * - `mcpServers` intersect by name (cannot expose a server the parent lacks).
 */
export function deriveExternalSessionPermission(
  parent: ResolvedSessionCeiling,
  child?: ResolvedSessionCeiling
): ResolvedSessionCeiling {
  if (!child) return { ...parent }

  const result: ResolvedSessionCeiling = {}

  const permissionMode = clampMode(parent.permissionMode, child.permissionMode)
  if (permissionMode) result.permissionMode = permissionMode

  const allowedTools = intersectAllow(parent.allowedTools, child.allowedTools)
  if (allowedTools) result.allowedTools = allowedTools

  const disallowedTools = unionDeny(parent.disallowedTools, child.disallowedTools)
  if (disallowedTools) result.disallowedTools = disallowedTools

  const mcpServers = intersectServers(parent.mcpServers, child.mcpServers)
  if (mcpServers) result.mcpServers = mcpServers

  const sandboxPolicy = clampSandboxPolicy(parent.sandboxPolicy, child.sandboxPolicy)
  if (sandboxPolicy) result.sandboxPolicy = sandboxPolicy

  if (parent.sandboxEnabled || child.sandboxEnabled) {
    result.sandboxEnabled = true
  }
  const sandboxTier = clampSandboxTier(parent.sandboxTier, child.sandboxTier)
  if (sandboxTier) result.sandboxTier = sandboxTier
  const projectId = parent.projectId ?? child.projectId
  if (projectId) result.projectId = projectId
  const environment = parent.environment ?? child.environment
  if (environment) result.environment = environment

  return result
}

/**
 * Capability-gated UX guards derived from an agent's discovered
 * {@link AcpCapabilities}. Mirrors the ACP `initialize` handshake:
 * - a single-turn agent (`multiTurn === false`, the `loadSession=false`
 *   analogue in our capability projection) cannot resume — never pass a
 *   prior `sessionId`.
 * - an agent that advertises a `supportedFileTypes` list without any
 *   `image/*` entry cannot receive image blocks — strip them before sending.
 *
 * Unknown capabilities default to permissive (`true`) so we never over-block
 * an agent that simply didn't advertise.
 */
export function deriveCapabilityGuards(capabilities: AcpCapabilities | undefined): {
  allowResume: boolean
  allowImages: boolean
} {
  const allowResume = capabilities?.multiTurn !== false

  const fileTypes = capabilities?.supportedFileTypes
  const allowImages =
    !fileTypes || fileTypes.length === 0 || fileTypes.some((t) => t.startsWith("image/"))

  return { allowResume, allowImages }
}

/**
 * Build the team's permission ceiling — the parent spec every teammate dispatch
 * is clamped against. Returns `undefined` when the team expresses no ceiling
 * (no allow-list, deny-list, or mode), so callers skip the clamp entirely.
 */
export function teamPermissionCeiling(
  config: AgentTeamConfig | undefined
): AgentPermissionCeiling | undefined {
  if (!config) return undefined
  const spec: AgentPermissionCeiling = {
    ...(config.allowedTools && config.allowedTools.length > 0
      ? { allowedTools: config.allowedTools }
      : {}),
    ...(config.disallowedTools && config.disallowedTools.length > 0
      ? { disallowedTools: config.disallowedTools }
      : {}),
    ...(config.defaultPermissionMode ? { permissionMode: config.defaultPermissionMode } : {}),
    ...(config.sandboxPolicy ? { sandboxPolicy: config.sandboxPolicy } : {}),
  }
  return Object.keys(spec).length > 0 ? spec : undefined
}
