import type { AgentEnvBinding, AgentExecutionPolicy } from "@cognia/agent-config-types"

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Host/runtime/sandbox hijack variables that user-configured or repo-declared
 * environment bindings must never inject or override (F13/F14 security gate).
 */
const BLOCKED_AGENT_ENV_EXACT = new Set([
  "COGNIA_ENGINE_PROFILE",
  "COGNIA_GATEWAY_TOKEN",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "NODE_OPTIONS",
  "BASH_ENV",
  "ENV",
  "PROMPT_COMMAND",
  "IFS",
])

const BLOCKED_AGENT_ENV_PREFIXES = ["COGNIA_SANDBOX_", "COGNIA_SANDBOXD_", "BWRAP_"]

export function isBlockedAgentEnvName(name: string): boolean {
  const upper = name.toUpperCase()
  if (BLOCKED_AGENT_ENV_EXACT.has(upper)) return true
  return BLOCKED_AGENT_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
}

export function isValidAgentEnvName(name: string): boolean {
  return ENV_NAME.test(name)
}

export interface ProjectEnvSecretRef {
  variable: string
  keyringRef: string
}

export interface ProjectEnvSource {
  variables?: Readonly<Record<string, string>>
  keyringReferences?: ReadonlyArray<ProjectEnvSecretRef>
}

export interface LayeredRuntimeEnvResult {
  /** Merged plain + agent-secret variables in `ProjectEnv < Character < Session` order. */
  env: Record<string, string>
  /**
   * Opaque project keyring secret references retained for host-side
   * dereferencing (never materialized as plaintext in renderer state). Any
   * variable overridden by Character or Session bindings is excluded.
   */
  projectSecretRefs: ProjectEnvSecretRef[]
}

/**
 * Convert plain variables from a `ProjectEnvironment` into `AgentEnvBinding[]`
 * so the single layered merge path handles `ProjectEnv < Character < Session`.
 */
export function projectEnvironmentToEnvBindings(
  source: ProjectEnvSource | null | undefined
): AgentEnvBinding[] {
  if (!source?.variables) return []
  const bindings: AgentEnvBinding[] = []
  for (const [name, value] of Object.entries(source.variables)) {
    if (!isValidAgentEnvName(name) || isBlockedAgentEnvName(name)) continue
    bindings.push({ name, kind: "plain", value })
  }
  return bindings
}

/**
 * Merge environment bindings in strict `ProjectEnv < Character < Session` order
 * while dropping sandbox/runtime-hijack variable names.
 */
export function mergeLayeredEnvBindings(input: {
  project?: readonly AgentEnvBinding[]
  character?: readonly AgentEnvBinding[]
  session?: readonly AgentEnvBinding[]
}): AgentEnvBinding[] {
  const projectAndChar = mergeAgentEnvBindings(input.project, input.character)
  return mergeAgentEnvBindings(projectAndChar, input.session).filter(
    (binding) => !isBlockedAgentEnvName(binding.name)
  )
}

/**
 * Resolve the unified layered runtime environment (`ProjectEnv < Character < Session`)
 * for built-in (`claude-sdk`, `ai-sdk`), `sandbox_bash`, and external agents
 * (F13 / F14). Project keyring references remain opaque refs for host-side
 * dereferencing unless overridden by a higher Character or Session layer.
 */
export async function resolveLayeredRuntimeEnv(input: {
  projectEnvironment?: ProjectEnvSource | null
  characterBindings?: readonly AgentEnvBinding[]
  sessionBindings?: readonly AgentEnvBinding[]
  readSecret: AgentSecretReader
}): Promise<LayeredRuntimeEnvResult> {
  const projectBindings = projectEnvironmentToEnvBindings(input.projectEnvironment)
  const merged = mergeLayeredEnvBindings({
    project: projectBindings,
    character: input.characterBindings,
    session: input.sessionBindings,
  })
  const env = await resolveAgentEnvironment(merged, input.readSecret)
  const higherNames = new Set(
    [...(input.characterBindings ?? []), ...(input.sessionBindings ?? [])].map((b) => b.name)
  )
  const projectSecretRefs: ProjectEnvSecretRef[] = []
  for (const ref of input.projectEnvironment?.keyringReferences ?? []) {
    if (!isValidAgentEnvName(ref.variable) || isBlockedAgentEnvName(ref.variable)) continue
    if (higherNames.has(ref.variable)) continue
    projectSecretRefs.push({ variable: ref.variable, keyringRef: ref.keyringRef })
  }
  return { env, projectSecretRefs }
}

export type AgentSecretReader = (secretRef: string) => Promise<string | null>

export class AgentEnvironmentError extends Error {
  readonly code: "invalid_name" | "secret_missing" | "secret_unavailable"
  readonly variableName: string

  constructor(code: AgentEnvironmentError["code"], variableName: string, options?: ErrorOptions) {
    const detail =
      code === "invalid_name"
        ? "has an invalid environment variable name"
        : code === "secret_missing"
          ? "has no value in the secure keyring"
          : "could not be read from the secure keyring"
    super(`Agent environment variable ${variableName} ${detail}`, options)
    this.name = "AgentEnvironmentError"
    this.code = code
    this.variableName = variableName
  }
}

/** Merge bindings in stable order; a later source replaces an earlier name. */
export function mergeAgentEnvBindings(
  agentBindings: readonly AgentEnvBinding[] | undefined,
  sessionBindings: readonly AgentEnvBinding[] | undefined
): AgentEnvBinding[] {
  const merged = new Map<string, AgentEnvBinding>()
  for (const binding of agentBindings ?? []) merged.set(binding.name, { ...binding })
  for (const binding of sessionBindings ?? []) {
    // Reinsert replacements so session-owned values retain session ordering.
    merged.delete(binding.name)
    merged.set(binding.name, { ...binding })
  }
  return [...merged.values()]
}

function validateMaxTurns(maxTurns: number | undefined): void {
  if (maxTurns !== undefined && (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 100)) {
    throw new RangeError("Agent execution policy maxTurns must be an integer between 1 and 100")
  }
}

export function resolveAgentExecutionPolicy(
  agentPolicy: AgentExecutionPolicy | null | undefined,
  sessionPolicy: AgentExecutionPolicy | null | undefined
): AgentExecutionPolicy {
  const maxTurns = sessionPolicy?.maxTurns ?? agentPolicy?.maxTurns
  validateMaxTurns(maxTurns)
  const envBindings = mergeAgentEnvBindings(agentPolicy?.envBindings, sessionPolicy?.envBindings)
  return {
    effort: sessionPolicy?.effort ?? agentPolicy?.effort,
    maxTurns,
    ...(envBindings.length > 0 ? { envBindings } : {}),
  }
}

/**
 * Materialize a policy immediately before dispatch. Secret values are returned
 * only in the ephemeral `SendOptions.env` map and never written back to the
 * Agent/session objects.
 */
export async function resolveAgentEnvironment(
  bindings: readonly AgentEnvBinding[] | undefined,
  readSecret: AgentSecretReader
): Promise<Record<string, string>> {
  const resolved: Record<string, string> = {}
  for (const binding of bindings ?? []) {
    if (!isValidAgentEnvName(binding.name)) {
      throw new AgentEnvironmentError("invalid_name", binding.name)
    }
    if (binding.kind === "plain") {
      resolved[binding.name] = binding.value
      continue
    }
    let value: string | null
    try {
      value = await readSecret(binding.secretRef)
    } catch (error) {
      throw new AgentEnvironmentError("secret_unavailable", binding.name, { cause: error })
    }
    if (!value) throw new AgentEnvironmentError("secret_missing", binding.name)
    resolved[binding.name] = value
  }
  return resolved
}
