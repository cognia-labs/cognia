/**
 * IM proactive-push delivery (control-plane notifications), the IM channel's
 * answer to the `conversation-channel` port's `deliverNotification`.
 *
 * The Notification Center fans a record to its `"im"` channel, and the kernel
 * (`lib/notifications/im-deliver.ts`) resolves which conversation the record
 * belongs in. This posts it there:
 *
 *   1. the conversation's bound ChatSession gives the `platformBinding`
 *      (adapterId + opaque conversationRef + delivery target);
 *   2. the per-conversation opt-in (`ConversationOverrideRow.proactivePush`)
 *      is enforced, fail-closed default OFF: customer-facing IM must not get
 *      surprise pushes;
 *   3. everything the message would carry is PII-gated (the same fail-closed
 *      gate auto-mode replies use), dropping the IM push, never the durable
 *      center record, on a hit;
 *   4. it is enqueued through the durable queue, idempotency-keyed on the
 *      record id so a coalesce bump never double-sends: an A2UI card when the
 *      record carries actions, plain text when it does not.
 *
 * ## Why the card path exists
 *
 * A record can carry one to three inline actions, and this channel used to
 * drop them, so "Plan awaiting approval / Approve / Discard" arrived in a
 * group chat as one sentence with no way to answer it. The buttons carry a
 * `notification_action` binding, which `ConnectorBus.dispatchConnectorCallback`
 * short-circuits into `./action-callback.ts` without a model turn, exactly as
 * it does for `issue_action`.
 *
 * Static-export safe: only Dexie writes + the outbound EventTarget wake bus,
 * zero Tauri IPC, identical to the inbound path.
 */

import type { NotificationRecord } from "@/types/notifications"
import type {
  ConversationChannel,
  ConversationNotificationOutcome,
} from "@/types/modules/ports/conversation-channel"
import { readForResolution } from "@/lib/db/conversation-overrides"
import { buildNotificationCardSurface } from "@/lib/notifications/im-card"
import { hasNoLeakingPii } from "@cognia/redact"
import { buildA2UISegment } from "../a2ui-bridge/a2ui-to-segments"
import { appendAudit } from "../audit"
import { enqueueAuthorized } from "../delivery-gateway"
import { findSessionByConversationKey } from "../session-bindings"

export interface NotificationDeliveryDeps {
  findSession?: typeof findSessionByConversationKey
  readOverride?: typeof readForResolution
  enqueue?: typeof enqueueAuthorized
  audit?: typeof appendAudit
  /** PII gate (defaults to `hasNoLeakingPii`). Returns true when SAFE to send. */
  isPiiSafe?: (text: string) => boolean
}

function bodyText(rec: NotificationRecord): string {
  return [rec.title, rec.body ?? ""]
    .map((s) => s.trim())
    .filter(Boolean)
    .join("\n")
}

/**
 * Everything the outbound message will actually contain.
 *
 * The gate used to see the title and body, which was the whole message while
 * this channel sent plain text. A card also renders each action's label and
 * the deep link, and an action can be registered by a PLUGIN
 * (`lib/notifications/plugin-bridge.ts`), so its label is not necessarily
 * product-authored text. Gating less than the card renders would let the
 * buttons carry out what the body was blocked for.
 */
/** Walk `meta` up to depth 5; returns false (fail-closed) if deeper nesting is encountered. */
function collectMetaStrings(value: unknown, out: string[], depth = 0): boolean {
  if (value == null) return true
  if (depth > 5) return false
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (trimmed) out.push(trimmed)
    return true
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!collectMetaStrings(item, out, depth + 1)) return false
    }
    return true
  }
  if (typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) {
      if (!collectMetaStrings(v, out, depth + 1)) return false
    }
  }
  return true
}

function gatedText(rec: NotificationRecord): string | null {
  const metaStrings: string[] = []
  if (rec.meta && !collectMetaStrings(rec.meta, metaStrings)) return null
  return [bodyText(rec), ...(rec.actions ?? []).map((a) => a.label), rec.href ?? "", ...metaStrings]
    .map((s) => s.trim())
    .filter(Boolean)
    .join("\n")
}

/**
 * Post one center record to `conversationKey`. Returns the structured
 * outcome; never throws: every skip / block path audits and returns, so a
 * failed IM push can't break the notification persist or the other channels.
 */
export async function deliverNotificationToConversation(
  input: Parameters<ConversationChannel["deliverNotification"]>[0],
  deps: NotificationDeliveryDeps = {}
): Promise<ConversationNotificationOutcome> {
  const { record: rec, conversationKey, signal } = input
  const findSession = deps.findSession ?? findSessionByConversationKey
  const readOverride = deps.readOverride ?? readForResolution
  const enqueue = deps.enqueue ?? enqueueAuthorized
  const audit = deps.audit ?? appendAudit
  const isPiiSafe = deps.isPiiSafe ?? hasNoLeakingPii

  try {
    signal?.throwIfAborted()
    const session = await findSession(conversationKey)
    signal?.throwIfAborted()
    const binding = session?.platformBinding
    if (!binding) {
      // No bound session → we can't reliably target the platform; skip
      // silently (no adapterId to audit against).
      return { status: "skipped", reason: "no-session", conversationKey }
    }
    if (!binding.deliveryTarget) {
      await audit({
        adapterId: binding.adapterId,
        kind: "notify.im_skipped",
        at: Date.now(),
        conversationKey,
        reason: "delivery_target_missing",
        fields: { notificationId: rec.id },
      })
      return { status: "skipped", reason: "delivery-target-missing", conversationKey }
    }

    const override = await readOverride(conversationKey).catch(() => undefined)
    signal?.throwIfAborted()
    if (override?.proactivePush !== true) {
      await audit({
        adapterId: binding.adapterId,
        kind: "notify.im_skipped",
        at: Date.now(),
        conversationKey,
        reason: "opt_in_off",
        fields: { notificationId: rec.id },
      })
      return { status: "skipped", reason: "opt-in-off", conversationKey }
    }

    const text = bodyText(rec)
    const gatePayload = gatedText(rec)
    if (gatePayload === null || !isPiiSafe(gatePayload)) {
      await audit({
        adapterId: binding.adapterId,
        kind: "notify.im_pii_blocked",
        at: Date.now(),
        conversationKey,
        reason: "pii_blocked",
        fields: { notificationId: rec.id },
      })
      return { status: "skipped", reason: "pii-blocked", conversationKey }
    }

    // A record with actions or a structured `meta.cardKind` (Plan approval,
    // GitHub/GitLab PR telemetry, Stacked PR delivery, Scheduler event) rides
    // the rich A2UI card surface; plain ambient notices stay lightweight text.
    const hasStructuredCard =
      typeof rec.meta?.cardKind === "string" && rec.meta.cardKind.trim().length > 0
    const segment =
      (rec.actions?.length ?? 0) > 0 || hasStructuredCard
        ? buildA2UISegment(`notification:${rec.id}`, buildNotificationCardSurface({ record: rec }))
        : { type: "text" as const, text: text || rec.title }

    const delivered = await enqueue(
      {
        personalContext: rec.personalContext,
        adapterId: binding.adapterId,
        conversationKey,
        request: {
          conversationRef: binding.conversationRef,
          deliveryTarget: binding.deliveryTarget,
          segments: [segment],
          // Idempotency keyed on `(id, count)` → retries of one notification
          // occurrence dedupe, while coalesced recurring task occurrences
          // (`count >= 2`) still deliver their new result.
          metadata: {
            idempotencyKey: rec.count > 1 ? `notify:${rec.id}:${rec.count}` : `notify:${rec.id}`,
          },
        },
        source: "ai-run",
        proactivePushKey: conversationKey,
        // The conversation is the one the record's session is bound to, so it is
        // that session's origin thread; a fence on it still holds (ADR-0239).
        authorization: {
          kind: "unattended",
          ownerRef: `notification:${rec.id}`,
          ...(session?.id ? { sessionId: session.id } : {}),
        },
      },
      { signal, schedulerDelivery: input.schedulerDelivery }
    )
    if (delivered.kind === "drafted") {
      return { status: "skipped", reason: "held-as-draft", conversationKey }
    }
    if (!signal?.aborted) {
      try {
        await audit({
          adapterId: binding.adapterId,
          kind: "notify.im_pushed",
          at: Date.now(),
          conversationKey,
          fields: { notificationId: rec.id, level: rec.level },
        })
      } catch {
        console.warn("notify.im_pushed audit failed after enqueue")
      }
    }
    return { status: "pushed", conversationKey, jobId: delivered.job.id }
  } catch (error) {
    // Fail-closed: a delivery error must never propagate into notify()'s
    // persist / other channels.
    return { status: "error", error: error instanceof Error ? error.message : String(error) }
  }
}
