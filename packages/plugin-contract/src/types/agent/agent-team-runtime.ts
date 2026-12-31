/**
 * Durable local AgentTeam runtime contracts. The run, child, trajectory,
 * checkpoint and steering records are owned by `@cognia/agent-orchestration`
 * (ADR-0217); this module binds the run record to the app's launch authority
 * (`AgentTeamExecutionConstraints`), which references app configuration types
 * the orchestration core never reads.
 */

import type { AgentTeamRunRecord as OrchestrationRunRecord } from "@cognia/agent-orchestration/records"

export * from "@cognia/agent-orchestration/records"

/** Explicit allowlist: never persist provider credentials with launch authority. */
export const AGENT_TEAM_SECURITY_CONFIG_KEYS = [
  "repositories",
  "environmentRef",
  "workingDir",
  "writeMode",
  "workspaceIsolation",
  "allowedTools",
  "disallowedTools",
  "defaultPermissionMode",
  "sandboxEnabled",
  "sandboxPolicy",
  "requirePlanApproval",
  "tokenBudget",
  "riskGating",
  "governancePolicy",
  "taskReview",
  "evidencePolicy",
  "githubDeliveryPolicy",
  "resourcePolicy",
  "userConstraints",
  "executionMode",
] as const satisfies readonly (keyof import("./agent-team").AgentTeamConfig)[]

/** Serializable launch authority. Missing snapshots must never resume with wider defaults. */
export interface AgentTeamExecutionConstraints {
  version: 1
  origin: string
  triggeredFrom: import("../workflow/visual").WorkflowTriggeredFrom
  permissionCeiling?: import("./permission-ceiling").AgentPermissionCeiling
  sessionId?: string
  sessionWorkingDir?: string
  requirePlanApprovalFloor: boolean
  /** The chat's operators answer the plan, not the person who asked. A retry keeps that. */
  operatorOnlyPlanApproval?: true
  entryPersona?: { id: string; name: string; systemPrompt: string }
  ultracode?: boolean
  /** The knowledge a launching workflow was allowed to read, frozen with its grant. */
  knowledgeAccess?: import("../../lib/knowledge-base/runtime/progressive-reading").KnowledgeReadingAccess
  /**
   * How many team-completion fan-outs led to this run. Frozen so a re-entered
   * run keeps the loop guard's count instead of starting again at zero.
   */
  triggerChainDepth?: number
  /**
   * Every teammate runs on the Host this run runs on, over any host its
   * binding names: a delivery's Squad run works in the delivery's worktree,
   * which exists there only (ADR-0264 §5).
   */
  colocateTeammates?: true
  /**
   * The Squad tasks this run was launched for (an issue dispatch). It works
   * these and the tasks it adds itself, never what another run left on the
   * board. Absent: the whole board.
   */
  taskScope?: string[]
  teamConfig?: Partial<
    Pick<import("./agent-team").AgentTeamConfig, (typeof AGENT_TEAM_SECURITY_CONFIG_KEYS)[number]>
  >
}

/** One durable team run, with the app's launch authority. */
export type AgentTeamRunRecord = OrchestrationRunRecord<AgentTeamExecutionConstraints>
