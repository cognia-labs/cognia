/**
 * Discord Interactions Webhook transport.
 *
 * IMPORTANT: Discord's Interactions Endpoint URL delivers ONLY interactions
 * (slash commands, message components, modal submits) — it NEVER delivers
 * message events (`MESSAGE_CREATE` / DMs). Those require the Gateway with the
 * MESSAGE_CONTENT intent. So this transport is interaction-only; a webhook-mode
 * bot answers buttons / slash commands but cannot receive chat messages.
 *
 * The Rust webhook route (`axum_app.rs::discord_webhook_handler`) has already
 * verified the Ed25519 signature, answered PING and autocomplete itself, and
 * written each other interaction to the ingress journal before telling Discord
 * it was received. Discord sends an interaction once, so its row is released
 * only when the ConnectorBus has it. The assistant's reply then flows out as a
 * normal channel message via REST (no gateway required).
 *
 * Modal-open is gateway-only: answering with a type-9 MODAL requires the modal
 * definition from the renderer's Dexie bindings, which the Rust route cannot
 * build synchronously — so in webhook mode a modal-open button degrades to a
 * plain callback.
 */

import { getBus } from "@/lib/connectors/bus"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import { untilTaken } from "../_shared/hand-over"
import { journaledWebhook, takeFromJournal, type JournalClaim } from "../_shared/journaled-webhook"
import { parseDiscordDispatch, parseDiscordInteraction, type DiscordDispatch } from "./parse"

export interface WebhookTransportHandle {
  stop: () => void
}

export interface WebhookTransportOptions {
  adapterId: string
  /** Bot's own user id (from /users/@me); may be "" if the probe failed. */
  selfId: string
  signal: AbortSignal
  /** Adapter-owned ingress applies policy gating and media enrichment. */
  emit: (event: NormalizedInboundEvent) => Promise<void>
  /** Whether an interaction is held up because the bus could not take it. */
  onWaiting?: (waiting: boolean) => void
}

function isInteraction(payload: unknown): payload is Record<string, unknown> {
  return typeof payload === "object" && payload !== null && !Array.isArray(payload)
}

/**
 * Subscribes to this adapter's journaled interactions and hands each one to the
 * ConnectorBus, in order. Resolves once the subscription is attached.
 */
export async function startWebhookTransport(
  opts: WebhookTransportOptions
): Promise<WebhookTransportHandle> {
  const { adapterId, selfId } = opts
  const stopping = new AbortController()
  const signal = AbortSignal.any([opts.signal, stopping.signal])
  const handle: WebhookTransportHandle = { stop: () => stopping.abort() }
  if (signal.aborted) return handle

  const take = async (
    interaction: Record<string, unknown>,
    claim?: JournalClaim
  ): Promise<"accepted" | "dropped"> => {
    if (claim && !(await claim.claim())) return "dropped"
    if (signal.aborted) return "dropped"
    const dispatch: DiscordDispatch = { t: "INTERACTION_CREATE", op: 0, d: interaction }
    const command = parseDiscordDispatch(adapterId, selfId, dispatch)
    if (command) {
      await opts.emit(command)
      return "accepted"
    }
    const callback = parseDiscordInteraction(adapterId, selfId, dispatch)
    if (callback && (await getBus().dispatchConnectorCallback(callback)) === "retry") {
      throw new Error("Discord callback awaiting durable admission")
    }
    return "accepted"
  }

  await new Promise<void>((ready, failed) => {
    void (async () => {
      const deliveries = journaledWebhook({
        adapterId,
        signal,
        accepts: isInteraction,
        onReady: ready,
      })
      for await (const delivery of deliveries) {
        const {
          __cogniaIngressId: ingressId,
          __cogniaIngressAdmitted: claimed,
          ...interaction
        } = delivery
        let waited = false
        const onFailure = () => {
          waited = true
          opts.onWaiting?.(true)
        }
        if (ingressId) {
          await takeFromJournal({
            adapterId,
            ingressId,
            claimed: claimed === true,
            signal,
            take: (claim) => take(interaction, claim),
            onFailure,
          })
        } else {
          await untilTaken(signal, async () => void (await take(interaction)), onFailure)
        }
        if (waited && !signal.aborted) opts.onWaiting?.(false)
      }
      // Stopped, possibly before the subscription was attached.
      ready()
    })().catch(failed)
  })
  return handle
}
