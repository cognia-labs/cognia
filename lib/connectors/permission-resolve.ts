import type { Character } from "@cognia/agent-config-types"
import type {
  AdapterInstanceRow,
  ConversationOverrideRow,
  ImHostCapabilityId,
} from "@/lib/db/connector-types"
import {
  intersectChannelSkillAllowances,
  intersectSkillSelectors,
} from "@/lib/skills/built-in/channel-allowance"
import { resolveRequireHitlForWrites } from "@/lib/skills/built-in/channel-ceiling"
import type { BuiltInSkill } from "@/lib/skills/built-in/types"

/** Undefined ceiling means the adapter imposes no additional restriction. */
export function adapterAllowsHostCapability(
  adapter: Pick<AdapterInstanceRow, "hostCapabilityCeiling"> | null | undefined,
  capability: ImHostCapabilityId
): boolean {
  const ceiling = adapter?.hostCapabilityCeiling
  return ceiling === undefined || ceiling.includes(capability)
}

export function resolveImHostCapabilities(input: {
  adapter: Pick<AdapterInstanceRow, "hostCapabilityCeiling"> | null | undefined
  override:
    | Pick<
        ConversationOverrideRow,
        "allowComputerUse" | "allowOcr" | "allowGoalDriving" | "allowScheduleTools"
      >
    | null
    | undefined
  characterComputerUseEnabled?: boolean
}): Record<ImHostCapabilityId, boolean> {
  const { adapter, override } = input
  return {
    computer_use:
      adapterAllowsHostCapability(adapter, "computer_use") &&
      input.characterComputerUseEnabled === true &&
      override?.allowComputerUse === true,
    ocr: adapterAllowsHostCapability(adapter, "ocr") && override?.allowOcr !== false,
    goal_driving:
      adapterAllowsHostCapability(adapter, "goal_driving") && override?.allowGoalDriving === true,
    schedule_tools:
      adapterAllowsHostCapability(adapter, "schedule_tools") &&
      override?.allowScheduleTools === true,
  }
}

/**
 * Whether the agent that answers may use Computer Use, as far as the answering
 * target goes. A direct turn runs the conversation's character, whose own
 * switch decides; a team or workflow owns its agents' ability, so the
 * character does not narrow it (`deriveImPermissionCeiling`).
 */
export function targetAllowsComputerUse(
  target: "direct" | "team" | "workflow",
  character: Pick<Character, "enableComputerUse"> | null | undefined
): boolean {
  return target === "direct" ? character?.enableComputerUse === true : true
}

/** A layer that keeps a conversation's Computer Use request from taking effect. */
export type ComputerUseLimit = "adapter" | "character"

export interface ComputerUseStanding {
  /** The conversation's own switch. */
  requested: boolean
  /** What a turn here actually gets. */
  effective: boolean
  /** Why a request does not take effect (empty when it does, or was not made). */
  limitedBy: ComputerUseLimit[]
  /** A team or workflow answers; its own agents decide whether they use it. */
  managedByTarget: boolean
}

/**
 * The conversation's Computer Use request next to what a turn gets, for a
 * surface that reports it. Reads the same gate the turn does
 * (`resolveImHostCapabilities`), so a settings list cannot call a switch
 * "on" that the bot's ceiling or the character turns off.
 */
export function resolveComputerUseStanding(input: {
  adapter: Pick<AdapterInstanceRow, "hostCapabilityCeiling"> | null | undefined
  override: Pick<ConversationOverrideRow, "allowComputerUse"> | null | undefined
  target: "direct" | "team" | "workflow"
  character?: Pick<Character, "enableComputerUse"> | null
}): ComputerUseStanding {
  const requested = input.override?.allowComputerUse === true
  const characterAllows = targetAllowsComputerUse(input.target, input.character)
  const effective = resolveImHostCapabilities({
    adapter: input.adapter,
    override: input.override,
    characterComputerUseEnabled: characterAllows,
  }).computer_use
  const limitedBy: ComputerUseLimit[] = []
  if (requested && !adapterAllowsHostCapability(input.adapter, "computer_use"))
    limitedBy.push("adapter")
  if (requested && !characterAllows) limitedBy.push("character")
  return { requested, effective, limitedBy, managedByTarget: input.target !== "direct" }
}

/** Intersect adapter ceilings, where an absent ceiling imposes no restriction. */
function intersectCeilings(a?: string[], b?: string[]): string[] | undefined {
  if (!a || !b) return a ?? b
  return intersectSkillSelectors(a, b)
}

/**
 * A queued source can lose grants while it waits, but cannot gain new ones.
 *
 * `builtInSkills` is the registered skill set; the conversation's skill
 * allowance needs it when one side is a list and the other is not (see
 * `intersectChannelSkillAllowances`).
 */
export function restrictQueuedImPermissions(
  acceptedAdapter: AdapterInstanceRow,
  acceptedOverride: ConversationOverrideRow | null,
  currentAdapter: AdapterInstanceRow,
  currentOverride: ConversationOverrideRow,
  builtInSkills: Iterable<Pick<BuiltInSkill, "id" | "family" | "imAccess">>
): { adapter: AdapterInstanceRow; override: ConversationOverrideRow } {
  return {
    adapter: {
      ...currentAdapter,
      builtInSkillCeiling: intersectCeilings(
        acceptedAdapter.builtInSkillCeiling,
        currentAdapter.builtInSkillCeiling
      ),
      hostCapabilityCeiling: intersectCeilings(
        acceptedAdapter.hostCapabilityCeiling,
        currentAdapter.hostCapabilityCeiling
      ) as AdapterInstanceRow["hostCapabilityCeiling"],
      muted: acceptedAdapter.muted === true || currentAdapter.muted === true,
    },
    override: {
      ...currentOverride,
      allowedBuiltInSkillIds: intersectChannelSkillAllowances(
        acceptedOverride?.allowedBuiltInSkillIds,
        currentOverride.allowedBuiltInSkillIds,
        builtInSkills
      ),
      allowComputerUse:
        acceptedOverride?.allowComputerUse === true && currentOverride.allowComputerUse === true,
      allowScheduleTools:
        acceptedOverride?.allowScheduleTools === true &&
        currentOverride.allowScheduleTools === true,
      allowGoalDriving:
        acceptedOverride?.allowGoalDriving === true && currentOverride.allowGoalDriving === true,
      allowOcr: acceptedOverride?.allowOcr !== false && currentOverride.allowOcr !== false,
      requireHitlForWrites:
        resolveRequireHitlForWrites(acceptedAdapter, acceptedOverride) ||
        resolveRequireHitlForWrites(currentAdapter, currentOverride),
      muted: acceptedOverride?.muted === true || currentOverride.muted === true,
    },
  }
}
