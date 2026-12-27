/**
 * Integration events become Bot events.
 *
 * This is the path a verified webhook takes. `publishIntegrationEvent` has
 * already checked the signature in Rust, deduplicated the delivery, and
 * written the durable row, so nothing here re-does any of it: the adapter
 * projects that record onto the source-neutral envelope and hands it to the
 * router.
 *
 * One projection step among several. `publishIntegrationEvent` runs it in its
 * own try and records whether it finished, so a Bot that cannot be routed
 * neither takes the other consumers down nor is silently dropped: the event
 * row stays pending and recovery re-runs this step (enqueueing is deduplicated
 * per installation and event).
 */

import { buildBotEventEnvelope } from "@/lib/bot/events/envelope"
import { integrationEventIdentity } from "@/lib/db/integration-types"
import {
  dispatchBotEvent,
  resolveBotEventRecipients,
  type BotEventRecipients,
  type DispatchBotEventInput,
  type DispatchBotEventResult,
} from "@/lib/bot/events/dispatch"
import { externalProvenance } from "@/lib/bot/events/provenance"
import type { IntegrationEventEnvelope } from "@cognia/plugin-contract/types/plugin/plugin-integration"

export type { BotEventRecipients }

function epochMs(value: string, fallback: number): number {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

export interface DispatchIntegrationEventToBotsOptions {
  /** Route to these installations only: the ones still owed the event. */
  installationIds?: readonly string[]
  /**
   * A retry passes the epoch-ms instant the event was first projected, so an
   * old event never reaches an installation created in between. The first
   * pass omits it: the installations present then are, by definition, the
   * ones that existed when it arrived.
   */
  installedBefore?: number
}

/**
 * One integration event as the router takes it, naming no recipient yet.
 *
 * The account id is carried as the routing key so an installation bound to one
 * GitHub account never sees another's events, which is the difference between
 * two teams sharing a Cognia install and two teams reading each other's pull
 * requests.
 */
function botEventOf(
  event: IntegrationEventEnvelope,
  options: DispatchIntegrationEventToBotsOptions
): DispatchBotEventInput {
  const now = Date.now()
  const integrationAccountId = event.accountId
  const envelope = buildBotEventEnvelope({
    source: "integration",
    sourceRecordId: integrationEventIdentity(event),
    type: event.eventType,
    // Routing decides the real values. These are placeholders the router
    // overwrites per recipient.
    installationId: "",
    triggerId: "",
    occurredAt: epochMs(event.occurredAt, now),
    receivedAt: epochMs(event.receivedAt, now),
    payload: event.payload,
    binding: { integrationAccountId },
    provenance: externalProvenance(),
    ...(event.actor
      ? {
          actor: {
            // A webhook tells us who acted on the far side, not who they are
            // here. `principalId` stays unset, so nothing downstream mistakes
            // this for a verified Cognia identity.
            kind: "human" as const,
            id: event.actor.id,
            ...(event.actor.label ? { displayName: event.actor.label } : {}),
          },
        }
      : {}),
    ...(event.resource
      ? {
          resource: {
            kind: event.resource.kind,
            id: event.resource.id,
            ...(event.resource.url ? { url: event.resource.url } : {}),
            ...(event.resource.parent ? { scope: event.resource.parent.id } : {}),
          },
        }
      : {}),
  })

  const { installationId: _i, triggerId: _t, deliveryId: _d, ...routable } = envelope

  return {
    envelope: routable,
    query: {
      source: "integration",
      type: event.eventType,
      integrationAccountId,
    },
    ...(options.installationIds ? { installationIds: options.installationIds } : {}),
    ...(options.installedBefore !== undefined ? { installedBefore: options.installedBefore } : {}),
    now,
  }
}

/** Which Bots the event reaches, without handing it to any of them. */
export function resolveIntegrationEventBots(
  event: IntegrationEventEnvelope,
  options: DispatchIntegrationEventToBotsOptions = {}
): Promise<BotEventRecipients> {
  return resolveBotEventRecipients(botEventOf(event, options))
}

export function dispatchIntegrationEventToBots(
  event: IntegrationEventEnvelope,
  options: DispatchIntegrationEventToBotsOptions = {}
): Promise<DispatchBotEventResult> {
  return dispatchBotEvent(botEventOf(event, options))
}
