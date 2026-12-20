// The `squad-templates` capability port (ADR-0250 §14): the Squad side of the
// template platform. The templates module instantiates, snapshots, updates
// and removes the Squads a squad template describes through it, and reads the
// user's squad templates from before the catalog for the one-time migration.
// The squads module (`lib/squads/module.ts`) provides it: squads builds on
// templates (its template tools, the apply and publish seams), so templates
// does not import the agent-team store. With no provider, instantiating a
// squad template fails and no legacy squad templates are migrated.

import type { AgentTeamTemplate } from "@cognia/plugin-contract/types/agent/agent-team"
import type { TemplateJson } from "@cognia/plugin-contract/lib/templates/contracts"
import type { TemplateInstantiationResult } from "@cognia/plugin-contract/templates/index"

/**
 * What the template platform needs from the agent-team store to instantiate,
 * snapshot, update and remove the Squad a squad template describes. The
 * templates module's agent-team adapter calls it; squads implements it.
 */
export interface AgentTeamTemplatePort {
  createTeam(
    input: Record<string, unknown>
  ): { id: string; leadId?: string } | Promise<{ id: string; leadId?: string }>
  addTeammate(input: Record<string, unknown>): { id: string } | Promise<{ id: string }>
  createTask(input: Record<string, unknown>): { id: string } | Promise<{ id: string }>
  deleteTeam(teamId: string): void | Promise<void>
  updateTeammate?(teammateId: string, patch: Record<string, unknown>): void | Promise<void>
  snapshot(resourceIds: Array<{ domain: string; id: string }>): TemplateJson | Promise<TemplateJson>
  update?(
    resourceIds: Array<{ domain: string; id: string }>,
    payload: TemplateJson
  ): TemplateInstantiationResult | Promise<TemplateInstantiationResult>
  isActive?(resourceIds: Array<{ domain: string; id: string }>): boolean | Promise<boolean>
}

export interface SquadTemplatesPort {
  /** The template platform's port onto the agent-team store. */
  agentTeam: AgentTeamTemplatePort
  /** The user's own (not built-in) squad templates from the agent-team store. */
  legacyTemplates(): readonly AgentTeamTemplate[]
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "squad-templates": SquadTemplatesPort
  }
}
