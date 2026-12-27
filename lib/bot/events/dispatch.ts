/**
 * The one place an event becomes rows.
 *
 * Everything about WHICH installations an event reaches is in the pure router.
 * What is here is the impure half: read the installations, resolve each one's
 * definition and ceiling, ask the router, and enqueue what it returns.
 *
 * Keeping the two apart is what lets the routing rules be tested against
 * fixtures without a database, and keeps the function that writes rows short
 * enough to read in one go.
 */

import {
  BotIntakePausedError,
  conversationIntakeRefusal,
  enqueueBotDelivery,
} from "@/lib/db/bot-event-deliveries"
import { defaultsFromConfigSchema } from "@/lib/bot/config/resolve-effective"
import {
  botInstallationWorkspaceId,
  isBotTriggerArmed,
  listBotInstallations,
} from "@/lib/db/bot-installations"
import type { BotEventDeliveryRow, BotInstallationRow } from "@/lib/db/bot-types"
import { readForResolution } from "@/lib/db/conversation-overrides"
import {
  botNotRunnableReason,
  resolveInstalledBot,
  type BotNotRunnableReason,
  type InstalledBot,
} from "@/lib/bot/installed-bot"
import type { BotEventEnvelopeV1 } from "@cognia/plugin-contract/types/bot/event"
import type {
  PluginBotPolicyV1,
  PluginBotTriggerDef,
} from "@cognia/plugin-contract/types/plugin/plugin-bot"

import { resolveBotInputBinding, type BotInputProblem } from "./input-binding"
import { botDeliveryId } from "./envelope"
import {
  onBoundAccount,
  routeBotEvent,
  projectBotDeliveryPolicy,
  triggerListens,
  type BotRouteQuery,
  type BotRouteResult,
  type BotTriggerBinding,
  type RejectedBotDelivery,
} from "./router"

export interface DispatchBotEventInput {
  /** The envelope minus the fields routing decides. */
  envelope: Omit<BotEventEnvelopeV1, "installationId" | "triggerId" | "deliveryId">
  query: BotRouteQuery
  /**
   * The workspace the event belongs to. A Bot installed for a workspace gets
   * only events of that workspace; an account-wide one gets them all. `null`
   * means the event belongs to a workspace nobody could name, so no workspace
   * Bot gets it. Leave it out for a source that has no workspaces.
   */
  workspaceId?: string | null
  organizationPolicy?: PluginBotPolicyV1
  /**
   * Re-route to these installations only. A projection retry passes the ones
   * that were not ready on the first pass, so the ones that already received
   * the event are not walked again.
   */
  installationIds?: readonly string[]
  /**
   * Skip installations created after this epoch-ms instant. A retried or
   * replayed event reaches the Bots that existed when it arrived, never one
   * installed since: an installation only receives work from its own start.
   */
  installedBefore?: number
  now?: number
}

export interface DispatchBotEventResult {
  /** Observer transfer lost a race to conversation pause; retain its receipt. */
  deferred?: true
  enqueued: BotEventDeliveryRow[]
  rejected: RejectedBotDelivery[]
  /** Installations whose definition or handler could not be resolved. */
  unresolved: string[]
  /**
   * The subset of `unresolved` that may still become runnable here: the
   * plugin has not registered the definition or its handler yet. An
   * installation that is disabled or owned by another host is not retryable.
   */
  retryable: string[]
}

/** Why an installation, or one of its triggers, does not get an event. */
export type BotEventSkipReason =
  /** None of its triggers listens for this kind of event. */
  | "not_listening"
  | BotNotRunnableReason
  /** It was installed after the event arrived. */
  | "installed_later"
  /** It belongs to a workspace, and the event is not known to belong to that one. */
  | "other_workspace"
  /** The trigger is switched off. */
  | "disarmed"
  /** The trigger has no account it can listen on. */
  | `input:${BotInputProblem}`
  /** The event came in on an account the trigger does not listen on. */
  | "other_account"
  | RejectedBotDelivery["reason"]
  | "conversation_paused"
  | "conversation_cancelled"

/** What one installation, or one of its triggers, does with an event. */
export interface BotEventRecipient {
  installationId: string
  /** Absent when the reason holds for the whole installation. */
  triggerId?: string
  /** The first reason it does not get the event. Absent when it does. */
  reason?: BotEventSkipReason
}

/** Bind one trigger to its input account, or say why it can hear nothing. */
function bindTrigger(
  resolved: InstalledBot,
  trigger: PluginBotTriggerDef
): BotTriggerBinding | "disarmed" | `input:${BotInputProblem}` {
  if (!isBotTriggerArmed(resolved.installation, trigger)) return "disarmed"
  const input = resolveBotInputBinding(resolved.installation, resolved.definition, trigger)
  if (input.kind === "invalid") return `input:${input.problem}`
  return {
    installationId: resolved.installation.id,
    config: {
      ...defaultsFromConfigSchema(resolved.definition.configSchema),
      ...resolved.installation.config,
    },
    trigger,
    policy: resolved.policy,
    ...(input.kind === "bound"
      ? { adapterId: input.adapterId, integrationAccountId: input.integrationAccountId }
      : {}),
  }
}

/**
 * Build the armed-trigger bindings for one resolved installation.
 *
 * A trigger that is disarmed, or has no account to listen on, produces no
 * binding at all rather than one the router later drops, so neither reaches
 * the rejection list, where it would read as a loop guard firing.
 */
export function bindingsForInstalledBot(resolved: InstalledBot): BotTriggerBinding[] {
  return resolved.definition.triggers
    .map((trigger) => bindTrigger(resolved, trigger))
    .filter((binding) => typeof binding !== "string")
}

/** Who an event reaches, worked out without writing anything. */
export interface BotEventRecipients extends BotRouteResult {
  /** The triggers behind the routed deliveries, for the intake re-check. */
  bindings: BotTriggerBinding[]
  /** See {@link DispatchBotEventResult}. */
  unresolved: string[]
  retryable: string[]
  /**
   * Every installation considered, with what it does with the event and why
   * not: one entry per trigger that listens for it, or one for the whole
   * installation when a reason holds for all of it.
   */
  recipients: BotEventRecipient[]
}

/**
 * The read half of {@link dispatchBotEvent}: which installations take the
 * event, and why each of the others does not.
 *
 * Dispatch enqueues exactly the `deliveries` this returns, so what a preview
 * shows and what happens are one answer.
 */
export async function resolveBotEventRecipients(
  input: DispatchBotEventInput
): Promise<BotEventRecipients> {
  const now = input.now ?? Date.now()
  const result: BotEventRecipients = {
    deliveries: [],
    rejected: [],
    bindings: [],
    unresolved: [],
    retryable: [],
    recipients: [],
  }
  const only = input.installationIds ? new Set(input.installationIds) : undefined
  const conversationKey = input.envelope.binding?.conversationKey
  const intake = conversationKey
    ? conversationIntakeRefusal(await readForResolution(conversationKey), input.envelope.receivedAt)
    : undefined

  for (const installation of await listBotInstallations()) {
    if (only && !only.has(installation.id)) continue
    const installationId = installation.id
    const resolved = await resolveInstalledBot(installation, {
      organizationPolicy: input.organizationPolicy,
    })
    const listening = resolved?.definition.triggers.filter((trigger) =>
      triggerListens(trigger, input.query)
    )
    const blocked = botNotRunnableReason(installation, resolved)
    const waiting = blocked === "not_ready"
    const reason = installationSkipReason(installation, input, blocked)
    if (waiting && !reason) result.unresolved.push(installationId)

    if (!resolved || !listening?.length || reason) {
      const skipped = listening?.length === 0 ? "not_listening" : (reason ?? "not_ready")
      if (skipped === "not_ready") result.retryable.push(installationId)
      result.recipients.push({ installationId, reason: skipped })
      continue
    }

    let owed = false
    for (const trigger of listening) {
      const entry = { installationId, triggerId: trigger.id }
      const binding = bindTrigger(resolved, trigger)
      if (typeof binding === "string") {
        result.recipients.push({ ...entry, reason: binding })
        continue
      }
      if (!onBoundAccount(binding, input.query)) {
        result.recipients.push({ ...entry, reason: "other_account" })
        continue
      }
      const routed = routeBotEvent({
        envelope: input.envelope,
        bindings: [binding],
        query: input.query,
        now,
      })
      const rejected = routed.rejected[0]
      if (rejected) {
        result.rejected.push(rejected)
        result.recipients.push({ ...entry, reason: rejected.reason })
      } else if (waiting) {
        owed = true
        result.recipients.push({ ...entry, reason: "not_ready" })
      } else if (intake) {
        result.recipients.push({
          ...entry,
          reason: intake === "conversation" ? "conversation_paused" : "conversation_cancelled",
        })
      } else {
        result.bindings.push(binding)
        result.deliveries.push(...routed.deliveries)
        result.recipients.push(entry)
      }
    }
    if (owed) result.retryable.push(installationId)
  }

  return result
}

/** The first reason that holds for the whole installation, its definition aside. */
function installationSkipReason(
  installation: BotInstallationRow,
  input: DispatchBotEventInput,
  blocked: BotNotRunnableReason | undefined
): BotEventSkipReason | undefined {
  if (blocked && blocked !== "not_ready") return blocked
  if (input.installedBefore !== undefined && installation.createdAt > input.installedBefore)
    return "installed_later"
  const workspaceId = botInstallationWorkspaceId(installation)
  return input.workspaceId !== undefined && workspaceId && workspaceId !== input.workspaceId
    ? "other_workspace"
    : undefined
}

export async function dispatchBotEvent(
  input: DispatchBotEventInput
): Promise<DispatchBotEventResult> {
  const now = input.now ?? Date.now()
  const { bindings, unresolved, retryable, recipients, ...routed } =
    await resolveBotEventRecipients({ ...input, now })
  const triggers = new Map(
    bindings.map((binding) => [
      JSON.stringify([binding.installationId, binding.trigger.id]),
      binding.trigger,
    ])
  )

  let deferred = recipients.some(({ reason }) => reason === "conversation_paused")
  const enqueued: BotEventDeliveryRow[] = []
  for (const delivery of routed.deliveries) {
    const trigger = triggers.get(JSON.stringify([delivery.installationId, delivery.triggerId]))
    try {
      enqueued.push(
        await enqueueBotDelivery({
          envelope: delivery.envelope,
          now,
          // The bindings were armed when they were read. Intake checks again
          // in the insert's own transaction, so a disarm that already
          // returned cannot still let this event in.
          ...(trigger ? { armedTrigger: trigger } : {}),
          ...(delivery.notBefore ? { notBefore: delivery.notBefore } : {}),
          ...(delivery.concurrencyKey ? { concurrencyKey: delivery.concurrencyKey } : {}),
          ...(delivery.holdConcurrencyWhileWaiting !== undefined
            ? { holdConcurrencyWhileWaiting: delivery.holdConcurrencyWhileWaiting }
            : {}),
          ...(delivery.retry ? { retry: delivery.retry } : {}),
          ...(delivery.coalesce ? { coalesce: delivery.coalesce } : {}),
        })
      )
    } catch (error) {
      if (!(error instanceof BotIntakePausedError)) throw error
      if (error.reason === "conversation") deferred = true
    }
  }

  return {
    enqueued,
    rejected: routed.rejected,
    unresolved,
    retryable,
    ...(deferred ? { deferred: true as const } : {}),
  }
}

/**
 * Start one run by hand, on a named installation and trigger.
 *
 * Separate from {@link dispatchBotEvent} rather than a flag on it, because
 * every filter that function applies is one a manual run has to skip, and a
 * `force` option would leave the safe path one boolean away from the unsafe
 * one:
 *
 *  * The candidate list is one installation, already chosen by the person.
 *  * The trigger is named, so the router's `triggerMatches` has nothing to
 *    decide, and it answers `false` for `manual` anyway, on purpose: a manual
 *    trigger is fired by a person, never by an arriving event.
 *  * A disarmed trigger still runs. Pressing Run IS the arming, for this once.
 *
 * What it does NOT skip is the queue. The delivery is enqueued exactly like
 * any other, so the lease, the concurrency key and the retry policy all apply.
 * A manual press during a busy period therefore waits behind the event-driven
 * run holding the same key instead of racing it, which is the whole reason
 * this goes through `enqueueBotDelivery` rather than straight to the runner.
 */
export interface DispatchManualBotRunInput {
  resolved: InstalledBot
  triggerId: string
  envelope: Omit<BotEventEnvelopeV1, "installationId" | "triggerId" | "deliveryId">
  now?: number
  /** Check mutable plugin registration at the actual admission boundary. */
  assertReady?: () => undefined
  /** The delivery this run is a Retry of. See `BotEventDeliveryRow.retryOf`. */
  retryOf?: string
}

export async function dispatchManualBotRun(
  input: DispatchManualBotRunInput
): Promise<BotEventDeliveryRow> {
  const trigger = input.resolved.definition.triggers.find((t) => t.id === input.triggerId)
  if (!trigger) {
    throw new Error(`bot trigger "${input.triggerId}" is not declared by this definition`)
  }

  const installationId = input.resolved.installation.id
  const envelope: BotEventEnvelopeV1 = {
    ...input.envelope,
    installationId,
    triggerId: trigger.id,
    deliveryId: botDeliveryId(input.envelope.eventId, installationId, trigger.id),
  }

  // Interpolated the same way the router does it, and scoped per installation
  // for the same reason: a manual run that ignored the key would run beside
  // the very delivery the key exists to serialise it against.
  const policy = projectBotDeliveryPolicy(trigger, envelope, input.now ?? Date.now())
  if (input.retryOf) {
    // A Retry is one old event a person asked for again, not part of a burst.
    // Debounced as if it had just arrived, it would drop newer events that are
    // waiting for their window to close.
    delete policy.notBefore
    delete policy.coalesce
  }
  return enqueueBotDelivery({
    envelope,
    ...(input.assertReady ? { assertReady: input.assertReady } : {}),
    ...(input.retryOf ? { retryOf: input.retryOf } : {}),
    ...policy,
    ...(input.now !== undefined ? { now: input.now } : {}),
  })
}
