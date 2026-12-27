/** Pure input-account resolution shared by intake, execution and credential brokers. */
import { credentialSourceForSlot } from "@/lib/bot/console/credential-candidates"
import type { BotCredentialBinding, BotInstallationRow } from "@/lib/db/bot-types"
import type {
  PluginBotCredentialSlot,
  PluginBotRequirementsV1,
  PluginBotTriggerDef,
} from "@cognia/plugin-contract/types/plugin/plugin-bot"
import type { BotEventEnvelopeV1 } from "@cognia/plugin-contract/types/bot/event"
import { PEER_REQUEST_TRIGGER_ID } from "@/lib/bot/peer/contract"

/** Why a trigger that listens on an account cannot receive anything. */
export type BotInputProblem =
  /** The slot it is set to is not one the definition declares. */
  | "undeclared"
  /** Nothing is connected to its slot. */
  | "unbound"
  /** Its slot holds an account of the other kind, or of a platform it does not listen on. */
  | "wrong_kind"
  /** Several accounts could be its input and nobody chose one. */
  | "unchosen"

export type BotInputBinding =
  | { kind: "unscoped" }
  | { kind: "invalid"; problem: BotInputProblem }
  | { kind: "bound"; slotId: string; adapterId?: string; integrationAccountId?: string }

type InputSettings = Pick<BotInstallationRow, "credentialBindings" | "triggerInputSlots">
type InputDefinition = {
  triggers: readonly PluginBotTriggerDef[]
  requires?: PluginBotRequirementsV1
}

/** The kind of account a trigger listens on, or undefined when it listens on none. */
export function botTriggerInputSource(
  trigger: PluginBotTriggerDef
): "connector" | "integration" | undefined {
  if (trigger.kind === "interaction") return "connector"
  if (trigger.kind !== "event") return undefined
  return trigger.source === "connector" || trigger.source === "integration"
    ? trigger.source
    : undefined
}

/**
 * Can this slot be the trigger's input? Read from the account it is bound to
 * and, while it is bound to none, from what its definition asks for. The
 * picker offers what this allows and the write refuses the rest.
 *
 * `adapterTypes` are the connector kinds known here, see
 * {@link credentialSourceForSlot}.
 */
export function botSlotFitsTrigger(
  slot: PluginBotCredentialSlot,
  binding: BotCredentialBinding | undefined,
  trigger: PluginBotTriggerDef,
  adapterTypes: readonly string[] = []
): boolean {
  const source = botTriggerInputSource(trigger)
  if (!source) return false
  if (
    trigger.kind === "interaction" &&
    slot.integration &&
    trigger.adapterTypes?.length &&
    !trigger.adapterTypes.includes(slot.integration)
  )
    return false
  if (binding?.adapterId || binding?.integrationAccountId) {
    const other = source === "connector" ? binding.integrationAccountId : binding.adapterId
    return !other
  }
  const asks = credentialSourceForSlot(slot, adapterTypes)
  return asks === "either" || (asks === "adapter") === (source === "connector")
}

/** The declared slots a trigger could listen on, for a picker. */
export function botTriggerInputSlots(
  bindings: InputSettings["credentialBindings"],
  definition: InputDefinition,
  trigger: PluginBotTriggerDef,
  adapterTypes: readonly string[] = []
): PluginBotCredentialSlot[] {
  return (definition.requires?.credentials ?? []).filter((slot) =>
    botSlotFitsTrigger(slot, bindings[slot.id], trigger, adapterTypes)
  )
}

export function resolveBotInputBinding(
  installation: InputSettings,
  definition: InputDefinition,
  trigger: PluginBotTriggerDef
): BotInputBinding {
  const source = botTriggerInputSource(trigger)
  if (!source) return { kind: "unscoped" }
  const slotId = installation.triggerInputSlots?.[trigger.id] ?? trigger.inputCredentialSlot
  const slots = definition.requires?.credentials
  const field = source === "connector" ? "adapterId" : "integrationAccountId"
  if (slotId !== undefined) {
    const slot = slots?.find((candidate) => candidate.id === slotId)
    if (!slot) return { kind: "invalid", problem: "undeclared" }
    const binding = installation.credentialBindings[slotId]
    if (!binding?.adapterId && !binding?.integrationAccountId)
      return { kind: "invalid", problem: "unbound" }
    return botSlotFitsTrigger(slot, binding, trigger)
      ? { kind: "bound", slotId, [field]: binding[field] }
      : { kind: "invalid", problem: "wrong_kind" }
  }
  // A mapping-aware definition never infers input from an output credential.
  if (definition.triggers.some((candidate) => candidate.inputCredentialSlot !== undefined))
    return { kind: "invalid", problem: "unchosen" }
  const candidates = Object.entries(installation.credentialBindings).filter(
    ([id, binding]) =>
      (!slots?.length || slots.some((slot) => slot.id === id)) &&
      binding[field] &&
      !(binding.adapterId && binding.integrationAccountId)
  )
  if (new Set(candidates.map(([, binding]) => binding[field])).size > 1)
    return { kind: "invalid", problem: "unchosen" }
  const candidate = candidates[0]
  if (candidate) return { kind: "bound", slotId: candidate[0], [field]: candidate[1][field] }
  // Credential-free legacy observers keep their explicitly supported wildcard behavior.
  return slots?.length ? { kind: "invalid", problem: "unbound" } : { kind: "unscoped" }
}

export function botInputStillMatches(
  installation: InputSettings,
  definition: InputDefinition,
  event: BotEventEnvelopeV1
): boolean {
  // A request from another Bot or Squad runs without a declared trigger, and
  // came through the Host rather than an account that could be rebound.
  if (event.triggerId === PEER_REQUEST_TRIGGER_ID && event.source === "bot") return true
  const trigger = definition.triggers.find((candidate) => candidate.id === event.triggerId)
  if (!trigger) return false
  // No account sent it: a person ran the trigger by hand.
  if (event.source !== "connector" && event.source !== "integration") return true
  const binding = resolveBotInputBinding(installation, definition, trigger)
  if (binding.kind === "invalid") return false
  if (binding.kind === "unscoped") return true
  return event.source === "connector"
    ? binding.adapterId === event.binding?.adapterId
    : binding.integrationAccountId === event.binding?.integrationAccountId
}
