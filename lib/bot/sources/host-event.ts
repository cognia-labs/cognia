/**
 * A host-owned answer becomes a Bot event for the one installation that asked.
 *
 * ADR-0264 §4: a stage handler parks in `waitForEvent` on a decision a person
 * owns; when the person settles it, the host announces the outcome here. The
 * event goes to that installation only, carries its plugin's namespace (so it
 * cannot pose as a host type or another plugin's), is correlated to the
 * handler's wait key, and has external provenance: a person decided it, no
 * Bot produced it.
 *
 * Source `bot`: a trigger subscribes to it exactly as to the plugin's own
 * `ctx.bots.emit` events, since both carry the plugin's namespace.
 */

import { buildBotEventEnvelope } from "@/lib/bot/events/envelope"
import { dispatchBotEvent } from "@/lib/bot/events/dispatch"
import { externalProvenance } from "@/lib/bot/events/provenance"
import { botCorrelationKey } from "@/lib/db/bot-event-deliveries"
import { getBotInstallation } from "@/lib/db/bot-installations"
import type { BotHostEventInput } from "@/types/modules/ports/bot-dispatch"

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** The plugin a Bot definition id belongs to (`<pluginId>:<botId>`), if any. */
function pluginIdOf(definitionId: string): string | undefined {
  const separator = definitionId.indexOf(":")
  return separator > 0 ? definitionId.slice(0, separator) : undefined
}

export async function dispatchHostEventToBot(
  input: BotHostEventInput
): Promise<{ delivered: boolean }> {
  if (!input.correlationKey.trim()) throw new Error("A host event needs a correlation key")
  const installation = await getBotInstallation(input.installationId)
  if (!installation) return { delivered: false }
  const pluginId = pluginIdOf(installation.definitionId)
  if (!pluginId || !new RegExp(`^${escapeRegExp(pluginId)}\\.[A-Za-z0-9_.-]+$`).test(input.type)) {
    throw new Error("A host event's type must be namespaced by the installation's plugin id")
  }
  // A row mirrored from a Host belongs to that Host; it delivers there.
  if (installation.status !== "enabled" || installation.syncedFromHost) return { delivered: false }

  const now = Date.now()
  const envelope = buildBotEventEnvelope({
    source: "bot",
    sourceRecordId: input.sourceRecordId,
    type: input.type,
    installationId: "",
    triggerId: "",
    occurredAt: input.occurredAt ?? now,
    receivedAt: now,
    payload: input.payload,
    provenance: externalProvenance(),
    actor: { kind: "system" },
    correlation: botCorrelationKey(installation.id, input.correlationKey),
    ...(input.resource ? { resource: input.resource } : {}),
  })
  const { installationId: _i, triggerId: _t, deliveryId: _d, ...routable } = envelope
  const result = await dispatchBotEvent({
    envelope: routable,
    query: { source: "bot", type: input.type },
    installationIds: [installation.id],
    now,
  })
  return { delivered: result.enqueued.length > 0 }
}
