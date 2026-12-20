/**
 * Which roster members cannot run on their execution binding, judged before a
 * run starts with the reconciliation dispatch applies to every turn
 * (`./member-execution-target.ts`). Readiness turns each issue into a blocker
 * whose action opens the member, the provider or the routing settings, so a
 * binding that names a missing deployment, a disabled provider, a mismatched
 * credential or a model role nothing resolves is fixed before the run, not
 * discovered as a failed dispatch.
 *
 * Judged without the run's budget downshift and without provider health: a
 * budget hint and an open breaker belong to one moment of one run, and a pool
 * that is only cooling down still has a deployment to run on later.
 */

import type { Character } from "@cognia/agent-config-types"
import type { DeploymentProfile } from "@cognia/provider-types/provider-profile"
import type { AgentTeam, AgentTeammate } from "@cognia/plugin-contract/types/agent/agent-team"
import { resolveTeammateCapabilities } from "./capability-resolver"
import {
  migrateTeammateExecutionBinding,
  resolveTeammateExecutionBinding,
} from "./execution-binding-resolver"
import {
  DeploymentPoolCoolingError,
  resolveMemberExecutionTarget,
  type MemberBindingDiagnostic,
} from "./member-execution-target"
import { teammateBaseAgentId } from "./teammate-character"
import {
  resolveTeammateModelSelection,
  teammateModelCatalog,
  type TeammateModelCatalog,
} from "./teammate-model-selection"

export type PreflightMember = Pick<AgentTeammate, "role"> &
  Partial<Pick<AgentTeammate, "id" | "config">>

export interface MemberBindingIssue {
  teammateId?: string
  diagnostic: MemberBindingDiagnostic
}

export interface MemberBindingIssuesInput {
  team: Pick<AgentTeam, "config">
  teammates: readonly PreflightMember[]
  deployments: readonly DeploymentProfile[]
  catalog: TeammateModelCatalog
  /** Saved agents backing members, by id, for the agent level of the pair. */
  baseAgents?: ReadonlyMap<string, Pick<Character, "providerId" | "model">>
  now?: number
}

/** The members dispatch reconciles: built-in workers, never the lead or an external agent. */
function judgedMembers(input: Pick<MemberBindingIssuesInput, "team" | "teammates">) {
  return input.teammates.flatMap((member) => {
    if (member.role !== "teammate") return []
    const config = member.config ?? {}
    const capabilities = resolveTeammateCapabilities(input.team, { config })
    // External agents run their own models; dispatch leaves their binding as authored.
    if ((config.runtime ?? "claude") !== "claude" || capabilities.externalAgentPresetIds.length > 0)
      return []
    const binding = resolveTeammateExecutionBinding({
      member: config.execution ?? migrateTeammateExecutionBinding(config),
      teamDefault: input.team.config?.defaultExecution,
    })
    return [{ member, config, capabilities, binding }]
  })
}

/** Whether any judged member's binding needs the deployment profile store. */
function needsProfiles(members: ReturnType<typeof judgedMembers>): boolean {
  return members.some(
    ({ binding }) =>
      Boolean(binding.policy.deploymentRef) ||
      Boolean(binding.candidateIds) ||
      Boolean(binding.policy.modelBindingRef) ||
      Boolean(binding.policy.credentialProfileRef)
  )
}

/** Every member whose binding cannot run, with the reason dispatch would give. */
export function memberBindingIssues(input: MemberBindingIssuesInput): MemberBindingIssue[] {
  const issues: MemberBindingIssue[] = []
  for (const { member, config, capabilities, binding } of judgedMembers(input)) {
    const baseAgentId = teammateBaseAgentId(capabilities)
    const baseAgent = baseAgentId ? input.baseAgents?.get(baseAgentId) : undefined
    const selection = resolveTeammateModelSelection({
      teammate: { role: member.role, config },
      team: input.team,
      ...(baseAgent ? { baseAgent } : {}),
      catalog: input.catalog,
    })
    try {
      const resolved = resolveMemberExecutionTarget({
        selection,
        binding,
        implicitBinding: !config.execution && Boolean(config.provider),
        deployments: input.deployments,
        catalog: input.catalog,
        ...(input.now !== undefined ? { now: input.now } : {}),
      })
      if (!resolved.ok)
        issues.push({
          ...(member.id ? { teammateId: member.id } : {}),
          diagnostic: resolved.diagnostic,
        })
    } catch (error) {
      // A pool that is cooling down recovers by itself.
      if (!(error instanceof DeploymentPoolCoolingError)) throw error
    }
  }
  return issues
}

/**
 * {@link memberBindingIssues} over this host's profile store, settings and
 * saved agents. Reads nothing when no member's binding names a deployment.
 */
export async function loadMemberBindingIssues(
  input: Pick<MemberBindingIssuesInput, "team" | "teammates">
): Promise<MemberBindingIssue[]> {
  const members = judgedMembers(input)
  if (!needsProfiles(members)) return []
  const [{ listDeploymentProfiles }, { getSettings }, { resolveCharacterById }] = await Promise.all(
    [
      import("@/lib/db/provider-profiles"),
      import("@/lib/db/settings"),
      import("@/lib/db/characters"),
    ]
  )
  const [deployments, settings] = await Promise.all([listDeploymentProfiles(), getSettings()])
  const baseAgents = new Map<string, Character>()
  for (const { capabilities } of members) {
    const id = teammateBaseAgentId(capabilities)
    if (!id || baseAgents.has(id)) continue
    const agent = await resolveCharacterById(id)
    if (agent) baseAgents.set(id, agent)
  }
  return memberBindingIssues({
    ...input,
    deployments,
    catalog: teammateModelCatalog(settings),
    baseAgents,
  })
}
