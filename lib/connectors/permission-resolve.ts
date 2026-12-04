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
