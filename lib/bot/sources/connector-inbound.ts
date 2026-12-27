/**
 * Connector inbound becomes Bot events.
 *
 * This is the seam between the two planes that share the word "bot". The IM
 * connector has its own eleven ways of handling a message and its own three
 * admission gates, and none of that is duplicated here. By the time this runs
 * the message has already been persisted, admitted, policy-matched and routed,
 * so what is projected is a decision the connector has already made.
 *
 * A Bot is a FAN-OUT CONSUMER, not a fourth execution target. `ImTargetKind`
 * stays `direct | team | workflow` because it answers "who runs this turn", and
 * an `interaction`-trigger Bot is an observer of a turn that was already
 * routed, exactly like a workflow trigger subscription.
 *
 * Deliberately best-effort. Inbound has other consumers and a Bot that cannot
 * be routed must not take a conversation down with it.
 */

import { buildBotEventEnvelope } from "@/lib/bot/events/envelope"
import {
  dispatchBotEvent,
  resolveBotEventRecipients,
  type BotEventRecipients,
  type DispatchBotEventInput,
  type DispatchBotEventResult,
} from "@/lib/bot/events/dispatch"
import { externalProvenance } from "@/lib/bot/events/provenance"
import { findActiveSessionForConversation } from "@/lib/connectors/session-bindings"
import { readForResolution } from "@/lib/db/conversation-overrides"
import { sessionWorkspaceId } from "@/lib/workspace/session-workspace"
import {
  connectorOccurrenceKey,
  deliveryTargetFromEvent,
  type NormalizedInboundEvent,
} from "@cognia/plugin-contract/types/connectors/event"

/** The one event type an `interaction` trigger matches. */
export const CONNECTOR_INBOUND_EVENT_TYPE = "connector.inbound"

/**
 * What a Bot is handed about a message.
 *
 * A projection, not the whole event. `raw` is the platform's own payload and
 * carries far more than a Bot needs, and this row is persisted, so the
 * narrowest useful shape is the right one. Segments and text come across
 * because they are what the message SAYS, which is the point.
 */
function payloadOf(event: NormalizedInboundEvent) {
  const deliveryTarget = deliveryTargetFromEvent(event)
  return {
    platform: event.platform,
    conversationKey: event.conversationKey,
    messageId: event.messageId,
    plainText: event.plainText,
    segments: event.segments,
    channelKind: event.channel.kind,
    selfMentioned: event.mentions.selfMentioned,
    // Preserve the adapter's address convention. A conversation key is an
    // opaque routing identity, not a portable encoding of container/topic ids.
    conversationAddress: deliveryTarget.address,
    ...(event.replyTo ? { replyToMessageId: event.replyTo.messageId } : {}),
    // The sendable target for THIS conversation at ingress time, so a Bot run
    // can bind the run-presentation plane (progress card, COT, approvals) and
    // reply without re-resolving the session's binding — which may have moved
    // topics by the time the delivery runs.
    deliveryTarget,
  }
}

export interface DispatchConnectorInboundToBotsInput {
  event: NormalizedInboundEvent
  now?: number
  /** Original durable IM acceptance, distinct from this delivery attempt. */
  acceptedAt?: number
  /** Offer it to these installations only: the ones that were not ready before. */
  installationIds?: readonly string[]
}

/**
 * The workspace a conversation belongs to: the one of the chat its messages go
 * to now. `null` when that chat is in none, or when there is no chat yet. Never
 * the workspace the app happens to show.
 */
async function conversationWorkspaceId(conversationKey: string): Promise<string | null> {
  const override = await readForResolution(conversationKey)
  return sessionWorkspaceId(await findActiveSessionForConversation(conversationKey, override))
}

/**
 * One inbound message as the router takes it, naming no recipient yet.
 *
 * The adapter INSTANCE is the routing key, so an installation bound to one
 * workspace's Slack never sees another's messages. The PLATFORM travels beside
 * it because `PluginBotInteractionTrigger.adapterTypes` narrows by platform,
 * which is a different question from which account it arrived on.
 */
async function botEventOf(
  input: DispatchConnectorInboundToBotsInput
): Promise<DispatchBotEventInput> {
  const now = input.now ?? Date.now()
  const event = input.event
  const workspaceId = await conversationWorkspaceId(event.conversationKey)
  const envelope = buildBotEventEnvelope({
    source: "connector",
    // Platforms number messages per chat, so the id names the chat as well. The
    // same message again is the same event.
    sourceRecordId: connectorOccurrenceKey(event),
    type: CONNECTOR_INBOUND_EVENT_TYPE,
    // Routing decides the real values, overwriting these per recipient.
    installationId: "",
    triggerId: "",
    occurredAt: event.timestamp,
    receivedAt: input.acceptedAt ?? now,
    payload: payloadOf(event),
    binding: {
      adapterId: event.adapterId,
      conversationKey: event.conversationKey,
      ...(workspaceId ? { workspaceId } : {}),
    },
    provenance: externalProvenance(),
    actor: {
      // The adapter's own classification when it made one. A sibling bot's
      // message reaching a Bot as `human` would be a loop the provenance guard
      // cannot see, because it looks only at what Cognia produced.
      kind: event.sender.kind ?? "human",
      id: event.sender.remoteUserId,
      ...(event.sender.displayName ? { displayName: event.sender.displayName } : {}),
      // No `principalId`. The connector knows who sent this on the platform,
      // not who they are here, and an approval's actor scope is derived from
      // that field.
    },
    resource: {
      kind: "conversation",
      id: event.conversationKey,
      scope: event.platform,
    },
  })

  const { installationId: _i, triggerId: _t, deliveryId: _d, ...routable } = envelope

  return {
    envelope: routable,
    query: {
      source: "connector",
      type: CONNECTOR_INBOUND_EVENT_TYPE,
      adapterId: event.adapterId,
      adapterType: event.platform,
    },
    workspaceId,
    now,
    ...(input.acceptedAt !== undefined ? { installedBefore: input.acceptedAt } : {}),
    ...(input.installationIds ? { installationIds: input.installationIds } : {}),
  }
}

/** Which Bots a message reaches, and why not the others, without handing it to any of them. */
export async function resolveConnectorInboundBots(
  input: DispatchConnectorInboundToBotsInput
): Promise<BotEventRecipients> {
  return resolveBotEventRecipients(await botEventOf(input))
}

/** Hand one inbound message to every Bot it reaches. */
export async function dispatchConnectorInboundToBots(
  input: DispatchConnectorInboundToBotsInput
): Promise<DispatchBotEventResult> {
  return dispatchBotEvent(await botEventOf(input))
}
