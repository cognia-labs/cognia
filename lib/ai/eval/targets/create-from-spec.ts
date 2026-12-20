/**
 * Build an {@link EvalTarget} from a {@link TargetSpec} + the target dep sets.
 * The run-config matrix calls this once per target variant.
 */

import type { TargetSpec } from "@cognia/eval-core/domain/run-config"
import type { EvalTarget } from "@cognia/eval-core"
import { createChatTarget, type ChatTargetDeps } from "./chat"
import { createTeamTarget, type TeamTargetDeps } from "./team"
import { createWorkflowTarget, type WorkflowTargetDeps } from "./workflow"
import { createTwinTarget } from "./twin"
import { createPromptSlotTarget, type PromptSlotTargetDeps } from "./prompt-slot"

export interface TargetDepsBundle {
  chat: ChatTargetDeps
  team: TeamTargetDeps
  workflow: WorkflowTargetDeps
  promptSlot: PromptSlotTargetDeps
}

export function createTargetFromSpec(spec: TargetSpec, deps: TargetDepsBundle): EvalTarget {
  switch (spec.kind) {
    case "chat":
      return createChatTarget(
        {
          label: spec.label,
          ...(spec.providerId ? { providerId: spec.providerId } : {}),
          model: spec.model,
          ...(spec.characterId ? { characterId: spec.characterId } : {}),
          ...(spec.cwd ? { cwd: spec.cwd } : {}),
          ...(spec.timeoutMs ? { timeoutMs: spec.timeoutMs } : {}),
        },
        deps.chat
      )
    case "team":
      return createTeamTarget(
        {
          label: spec.label,
          teamId: spec.teamId,
          ...(spec.timeoutMs ? { timeoutMs: spec.timeoutMs } : {}),
          ...(spec.maxCostUsd !== undefined ? { maxCostUsd: spec.maxCostUsd } : {}),
          ...(spec.price ? { price: spec.price } : {}),
        },
        deps.team
      )
    case "workflow":
      return createWorkflowTarget(
        {
          label: spec.label,
          workflowId: spec.workflowId,
          ...(spec.versionId ? { versionId: spec.versionId } : {}),
          ...(spec.timeoutMs ? { timeoutMs: spec.timeoutMs } : {}),
        },
        deps.workflow
      )
    case "twin":
      return createTwinTarget(
        {
          label: spec.label,
          twinId: spec.twinId,
          model: spec.model,
          ...(spec.providerId ? { providerId: spec.providerId } : {}),
          ...(spec.timeoutMs ? { timeoutMs: spec.timeoutMs } : {}),
        },
        deps.chat
      )
    case "prompt-slot":
      return createPromptSlotTarget(spec, deps.promptSlot)
    default: {
      const exhaustive: never = spec
      throw new Error(`createTargetFromSpec: unknown target kind ${JSON.stringify(exhaustive)}`)
    }
  }
}
