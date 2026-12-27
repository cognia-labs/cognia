/**
 * Which installations does this event reach, and how should each delivery be
 * scheduled?
 *
 * Pure. No clock beyond the `now` the caller passes, no database, no side
 * effects. The caller owns enqueueing, which keeps the routing rules testable
 * against fixtures and keeps the one place that writes rows small enough to
 * read.
 *
 * The trigger index is derived from installations rather than stored. A table
 * would need to be kept in step with every installation edit, and an index
 * that disagrees with the installations it indexes is a Bot that fires when it
 * should not, which is the failure mode with no error message.
 */

import type { BotEventEnvelopeV1, BotEventSource } from "@cognia/plugin-contract/types/bot/event"
import type {
  PluginBotPolicyV1,
  PluginBotRetryPolicy,
  PluginBotTriggerDef,
} from "@cognia/plugin-contract/types/plugin/plugin-bot"

import { botDeliveryId, interpolateEnvelopeTemplate } from "./envelope"
import { evaluateBotLoopGuard, type BotLoopVerdict } from "./provenance"
import { botConditionMismatch } from "./conditions"

/** One armed trigger belonging to one installation. */
export interface BotTriggerBinding {
  installationId: string
  config?: Record<string, unknown>
  trigger: PluginBotTriggerDef
  /** The already-resolved ceiling, for the self-trigger opt-in. */
  policy?: PluginBotPolicyV1
  /** Connector adapter this installation is bound to, when it has one. */
  adapterId?: string
  /** Integration account this installation is bound to, when it has one. */
  integrationAccountId?: string
}

export interface BotRouteQuery {
  source: BotEventSource
  type: string
  /** The connector INSTANCE the event arrived on, for binding narrowing. */
  adapterId?: string
  /**
   * The connector's PLATFORM (`slack`, `lark`, …), for an `interaction`
   * trigger that narrows by platform.
   *
   * Separate from `adapterId` because they are different things and were being
   * compared to each other: `PluginBotInteractionTrigger.adapterTypes` lists
   * platforms, and matching it against an instance id meant a trigger that
   * narrowed by platform could never fire.
   */
  adapterType?: string
  integrationAccountId?: string
}

/**
 * Is the event on the account this binding is bound to? One bound to none
 * takes every account's.
 */
export function onBoundAccount(binding: BotTriggerBinding, query: BotRouteQuery): boolean {
  if (query.source === "connector")
    return !binding.adapterId || binding.adapterId === query.adapterId
  if (query.source === "integration")
    return (
      !binding.integrationAccountId || binding.integrationAccountId === query.integrationAccountId
    )
  return true
}

/**
 * Does this trigger listen for an event of this shape?
 *
 * Kind-specific, because the kinds answer genuinely different questions. An
 * `event` trigger matches on source and type. An `interaction` trigger matches
 * connector inbound and optionally narrows to adapter types. A `schedule`,
 * `poll` or `derivedState` trigger is fired BY its own producer and is never
 * matched from an inbound event, which is why they answer false here rather
 * than matching everything.
 */
export function triggerListens(trigger: PluginBotTriggerDef, query: BotRouteQuery): boolean {
  switch (trigger.kind) {
    case "event":
      return trigger.source === query.source && trigger.types.includes(query.type)
    case "interaction":
      if (query.source !== "connector") return false
      if (!trigger.adapterTypes || trigger.adapterTypes.length === 0) return true
      return query.adapterType !== undefined && trigger.adapterTypes.includes(query.adapterType)
    case "manual":
      return query.source === "manual"
    case "schedule":
    case "poll":
    case "derivedState":
      // Fired by the scheduler, never matched from an inbound event.
      return false
  }
}

/** Does this binding accept an event of this shape, on the account it came from? */
export function triggerMatches(binding: BotTriggerBinding, query: BotRouteQuery): boolean {
  return triggerListens(binding.trigger, query) && onBoundAccount(binding, query)
}

/** A delivery the caller should enqueue. */
export interface RoutedBotDelivery {
  installationId: string
  triggerId: string
  envelope: BotEventEnvelopeV1
  /** At most one delivery per key runs at a time. */
  concurrencyKey?: string
  holdConcurrencyWhileWaiting?: boolean
  /** Hold the delivery until this instant, for a debounced trigger. */
  notBefore?: number
  /** The trigger's declared retry policy, snapshotted onto the row at enqueue. */
  retry?: PluginBotRetryPolicy
  coalesce?: "latest" | "all"
}

/**
 * The key a `poll` or `derivedState` trigger's slots serialise on when the
 * trigger declares none.
 *
 * Its cursor and last edge value are one register, read by each slot when it
 * first runs and advanced when it commits. Two slots of the trigger running at
 * once (a run longer than the interval, a host catching up) would both read
 * the same cursor and handle the same page twice, so they take turns. A
 * declared `concurrencyKey` replaces it. In the host's reserved `__host:`
 * namespace, so no interpolated author key can collide with it.
 */
function timedTriggerSlotKey(trigger: PluginBotTriggerDef, prefix: string): string | undefined {
  return trigger.kind === "poll" || trigger.kind === "derivedState"
    ? `${prefix}__host:trigger:${trigger.id}`
    : undefined
}

/** Shared projection for event, manual and timed trigger producers. */
export function projectBotDeliveryPolicy(
  trigger: PluginBotTriggerDef,
  envelope: BotEventEnvelopeV1,
  now: number
): Pick<
  RoutedBotDelivery,
  "concurrencyKey" | "holdConcurrencyWhileWaiting" | "notBefore" | "retry" | "coalesce"
> {
  const prefix = `${envelope.installationId}::`
  if (trigger.correlationKey)
    envelope.correlation = prefix + interpolateEnvelopeTemplate(trigger.correlationKey, envelope)
  const concurrencyKey = trigger.concurrencyKey
    ? prefix + interpolateEnvelopeTemplate(trigger.concurrencyKey, envelope)
    : timedTriggerSlotKey(trigger, prefix)
  return {
    ...(concurrencyKey ? { concurrencyKey } : {}),
    ...(trigger.holdConcurrencyWhileWaiting !== undefined
      ? { holdConcurrencyWhileWaiting: trigger.holdConcurrencyWhileWaiting }
      : {}),
    ...(trigger.debounceMs && trigger.debounceMs > 0
      ? { notBefore: now + trigger.debounceMs }
      : {}),
    ...(trigger.retry ? { retry: trigger.retry } : {}),
    ...(trigger.coalesce ? { coalesce: trigger.coalesce } : {}),
  }
}

/** A binding the event reached but that refused it, and why. */
export interface RejectedBotDelivery {
  installationId: string
  triggerId: string
  reason: Extract<BotLoopVerdict, { allowed: false }>["reason"] | `condition:${string}`
}

export interface BotRouteResult {
  deliveries: RoutedBotDelivery[]
  rejected: RejectedBotDelivery[]
}

export interface RouteBotEventInput {
  /**
   * The envelope, with `installationId` and `triggerId` unset. Routing is what
   * decides those, and one event legitimately becomes several deliveries.
   */
  envelope: Omit<BotEventEnvelopeV1, "installationId" | "triggerId" | "deliveryId">
  bindings: readonly BotTriggerBinding[]
  query: BotRouteQuery
  now?: number
}

/**
 * Fan one event out to every binding that accepts it.
 *
 * A binding the loop guard refuses is reported rather than dropped, because
 * "the Bot ignored my comment" and "the Bot refused to answer itself" look
 * identical from outside and only one of them is a bug.
 */
export function routeBotEvent(input: RouteBotEventInput): BotRouteResult {
  const now = input.now ?? Date.now()
  const deliveries: RoutedBotDelivery[] = []
  const rejected: RejectedBotDelivery[] = []

  for (const binding of input.bindings) {
    if (!triggerMatches(binding, input.query)) continue

    const envelope: BotEventEnvelopeV1 = {
      ...input.envelope,
      installationId: binding.installationId,
      triggerId: binding.trigger.id,
      deliveryId: botDeliveryId(input.envelope.eventId, binding.installationId, binding.trigger.id),
    }

    const verdict = evaluateBotLoopGuard({
      envelope,
      installationId: binding.installationId,
      allowSelfTriggering: binding.policy?.allowSelfTriggering,
    })

    const mismatch = botConditionMismatch(binding.trigger.conditions, envelope, binding.config)
    if (mismatch) {
      rejected.push({
        installationId: binding.installationId,
        triggerId: binding.trigger.id,
        reason: `condition:${mismatch}`,
      })
      continue
    }
    if (!verdict.allowed) {
      rejected.push({
        installationId: binding.installationId,
        triggerId: binding.trigger.id,
        reason: verdict.reason,
      })
      continue
    }

    deliveries.push({
      installationId: binding.installationId,
      triggerId: binding.trigger.id,
      envelope,
      ...projectBotDeliveryPolicy(binding.trigger, envelope, now),
    })
  }

  return { deliveries, rejected }
}
