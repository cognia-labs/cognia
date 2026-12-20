// Notification V2 webhook send pass — drains prepared webhook intents.
//
// A `feishu-webhook` intent is persisted WITHOUT an outbound job (webhooks
// don't ride the connector queue). This pass is the sender: it claims each
// eligible webhook intent, runs it through `deliverFeishuWebhook`, appends
// the attempt evidence, and transitions the intent — the same durability +
// recovery contract the connector lane gets via the outbound runner, owned
// here because webhooks are one-way and have no runner of their own.
//
// Recovery is identical in spirit: a crash between send and transition
// leaves the intent `sending`, which the reconciler's stale-send recovery
// re-evaluates — the executor's `timeout-unknown` semantics mean a maybe-
// sent webhook is NEVER blindly re-sent (the platform may have it already).

import { getDb, type CogniaDB } from "@/lib/db/schema"
import { nanoid } from "nanoid"
import {
  isWholeIntent,
  type WholeNotificationDeliveryIntent,
} from "@cognia/plugin-contract/types/notifications/delivery"
import type { NotificationTarget } from "@cognia/plugin-contract/types/notifications/target"
import type { NotificationRenderedPayload } from "@cognia/plugin-contract/types/notifications/result"
import type {
  NotificationCategory,
  NotificationPurpose,
} from "@cognia/plugin-contract/types/notifications/decision"
import { scopeKeyOf } from "@cognia/plugin-contract/types/notifications/scope"
import { getNotificationTarget } from "@/lib/db/notification-targets"
import { getNotificationSubscription } from "@/lib/db/notification-subscriptions"
import { appendDeliveryAttempt, transitionIntent } from "@/lib/db/notification-delivery"
import { getExecutionRun } from "@/lib/db/execution-runs"
import {
  deliverFeishuWebhook,
  type FeishuWebhookDeps,
  type FeishuWebhookResult,
} from "./feishu-webhook"
import { commitPublicationRender, getPublication } from "@/lib/db/notification-publications"
import { NotificationDeliveryRejection } from "./governed"
import { personalContextForExecutionRun } from "./facts"
import {
  checkPersonalSink,
  unverifiedPersonalSinkContext,
  type PersonalSinkContext,
} from "@/lib/execution/personal-sink"
import { hasNoLeakingPiiDeep } from "@cognia/redact"

/** Eligible webhook intents — `queued`/`prepared` with no outbound job. */
async function listPendingWebhookIntents(
  now: number,
  limit: number,
  scopeKey?: string
): Promise<WholeNotificationDeliveryIntent[]> {
  // Unsettled rows are never compacted; the guard says so to the type system.
  const rows = await getDb()
    .notificationDeliveryIntents.where("status")
    .anyOf("prepared", "queued")
    .filter((i) => {
      if (i.outboundJobId !== undefined) return false // connector lane owns these
      if (scopeKey && !i.scopeKey.startsWith(scopeKey)) return false
      if (i.notBefore !== undefined && i.notBefore > now) return false
      if (i.expiresAt !== undefined && i.expiresAt <= now) return false
      if (i.nextAttemptAt !== undefined && i.nextAttemptAt > now) return false
      return true
    })
    .limit(limit)
    .toArray()
  return rows.filter(isWholeIntent)
}

function inferRunIdFromIntent(intent: WholeNotificationDeliveryIntent): string | undefined {
  if (intent.scope.runtimeId) return intent.scope.runtimeId
  if (intent.logicalKey?.startsWith("run:")) {
    const parts = intent.logicalKey.split(":")
    if (parts[1]) return parts[1]
  }
  return undefined
}

async function resolveIntentPersonalContext(
  intent: WholeNotificationDeliveryIntent
): Promise<PersonalSinkContext | null> {
  const runId = inferRunIdFromIntent(intent)
  if (runId) {
    const run = await getExecutionRun(runId)
    if (!run) return unverifiedPersonalSinkContext("webhook source run unavailable")
    return personalContextForExecutionRun(run).personalContext
  }
  if (intent.notificationId) {
    const rec = await getDb().notifications.get(intent.notificationId)
    if (rec?.personalContext) return rec.personalContext
    if (rec) return unverifiedPersonalSinkContext("notification missing personal context")
  }
  return null
}

type WebhookAuthCheck =
  | { ok: true; target: NotificationTarget }
  | {
      ok: false
      terminalStatus: "cancelled" | "superseded" | "rejected" | "expired"
      errorCode: string
    }

async function checkWebhookSendAuthorization(
  intent: WholeNotificationDeliveryIntent,
  expectedIntentStatus: readonly WholeNotificationDeliveryIntent["status"][],
  initialDb: CogniaDB,
  signal?: AbortSignal,
  now: number = Date.now()
): Promise<WebhookAuthCheck> {
  if (signal?.aborted || getDb() !== initialDb) {
    return { ok: false, terminalStatus: "cancelled", errorCode: "worker-stopped" }
  }
  const liveIntent = await getDb().notificationDeliveryIntents.get(intent.id)
  if (!liveIntent || !expectedIntentStatus.includes(liveIntent.status)) {
    return { ok: false, terminalStatus: "cancelled", errorCode: "intent-not-live" }
  }
  if (liveIntent.expiresAt !== undefined && liveIntent.expiresAt <= now) {
    return { ok: false, terminalStatus: "expired", errorCode: "intent-expired" }
  }
  const target = await getNotificationTarget(intent.targetId)
  if (
    !target ||
    target.deletedAt !== undefined ||
    !target.enabled ||
    target.address.kind !== "feishu-webhook" ||
    target.consent.mode !== "proactive"
  ) {
    return { ok: false, terminalStatus: "cancelled", errorCode: "target-revoked" }
  }
  if (target.version !== intent.targetVersion) {
    return { ok: false, terminalStatus: "superseded", errorCode: "target-version-moved" }
  }
  if (intent.subscriptionId) {
    const sub = await getNotificationSubscription(intent.subscriptionId)
    if (!sub || sub.deletedAt !== undefined || !sub.enabled || !sub.targetIds.includes(target.id)) {
      return { ok: false, terminalStatus: "cancelled", errorCode: "subscription-revoked" }
    }
    if (intent.subscriptionVersion !== undefined && sub.version !== intent.subscriptionVersion) {
      return { ok: false, terminalStatus: "superseded", errorCode: "subscription-version-moved" }
    }
  }
  const personalContext = await resolveIntentPersonalContext(intent)
  if (personalContext) {
    const decision = await checkPersonalSink(
      personalContext,
      { kind: "unknown", label: "feishu-webhook" },
      intent.payload,
      target.address
    )
    if (decision.outcome !== "allow") {
      return { ok: false, terminalStatus: "rejected", errorCode: "personal-withheld" }
    }
  }
  if (signal?.aborted || getDb() !== initialDb) {
    return { ok: false, terminalStatus: "cancelled", errorCode: "worker-stopped" }
  }
  return { ok: true, target }
}

/**
 * Send eligible webhook intents, bounded to `limit`. Each send claims the
 * intent (`sending`), executes the webhook, appends the attempt, and lands
 * the intent on `accepted`/`failed`/`rejected`/`delivery-unknown` or back
 * on `queued` with backoff for a retryable outcome. Returns the counts.
 */
export async function sendPendingWebhookIntents(input: {
  deps: FeishuWebhookDeps
  scopeKey?: string
  signal?: AbortSignal
  now?: number
  limit?: number
}): Promise<{ sent: number; failed: number; retried: number; scanned: number }> {
  const initialDb = getDb()
  if (input.signal?.aborted) return { sent: 0, failed: 0, retried: 0, scanned: 0 }
  const now = input.now ?? Date.now()
  const limit = input.limit ?? 64
  const pending = await listPendingWebhookIntents(now, limit, input.scopeKey)
  let sent = 0
  let failed = 0
  let retried = 0

  for (const intent of pending) {
    if (input.signal?.aborted || getDb() !== initialDb) break

    const preAuth = await checkWebhookSendAuthorization(
      intent,
      ["prepared", "queued"],
      initialDb,
      input.signal,
      now
    )
    if (!preAuth.ok) {
      if (preAuth.errorCode === "worker-stopped" || preAuth.errorCode === "intent-not-live") {
        continue
      }
      if (preAuth.terminalStatus === "rejected") {
        const db = getDb()
        await db.transaction(
          "rw",
          [db.notificationDeliveryIntents, db.notificationDeliveryAttempts],
          async () => {
            const moved = await transitionIntent(
              intent.id,
              ["prepared", "queued"],
              { status: "rejected" },
              db
            )
            if (moved) {
              await appendDeliveryAttempt(
                {
                  intentId: intent.id,
                  outcome: "content-rejected",
                  errorCode: preAuth.errorCode,
                  startedAt: now,
                  outboundJobId: intent.id,
                },
                db
              )
            }
          }
        )
        failed += 1
      } else {
        await transitionIntent(intent.id, ["prepared", "queued"], {
          status: preAuth.terminalStatus,
        })
      }
      continue
    }

    // Claim — only one sender may transition queued → sending.
    const claimed = await transitionIntent(intent.id, ["prepared", "queued"], {
      status: "sending",
      lastAttemptAt: now,
    })
    if (!claimed) continue

    let preWireTerminal = null as "cancelled" | "superseded" | "rejected" | "expired" | null
    let stoppedBeforeWire = false

    // A secret-resolution or transport fault inside the executor must not
    // escape — it would abort the whole batch AND wedge this claimed intent
    // in `sending`. A fault here means the send never reached the platform
    // (no blind re-send risk), so classify it `internal-error` and let the
    // retry/terminal logic below land the intent.
    const result = await deliverFeishuWebhook({
      target: preAuth.target,
      payload: intent.payload,
      deps: input.deps,
      beforeSend: async () => {
        const wireAuth = await checkWebhookSendAuthorization(
          intent,
          ["sending"],
          initialDb,
          input.signal,
          input.now ?? Date.now()
        )
        if (!wireAuth.ok) {
          if (wireAuth.errorCode === "worker-stopped") {
            stoppedBeforeWire = true
          } else {
            preWireTerminal = wireAuth.terminalStatus
          }
          return {
            ok: false,
            outcome: wireAuth.terminalStatus === "rejected" ? "content-rejected" : "cancelled",
            errorCode: wireAuth.errorCode,
          }
        }
        return { ok: true }
      },
    }).catch((): FeishuWebhookResult => ({ outcome: "internal-error", errorCode: "sender-fault" }))

    if (stoppedBeforeWire) {
      if (getDb() === initialDb) {
        await transitionIntent(intent.id, "sending", { status: "queued" }).catch(() => undefined)
      }
      break
    }

    const outcome = result.outcome
    const startedAt = intent.lastAttemptAt ?? now

    // Append the attempt + land the intent. Retryable outcomes re-queue with
    // backoff; terminal ones close the intent.
    const terminal =
      outcome === "accepted"
        ? "accepted"
        : outcome === "cancelled"
          ? (preWireTerminal ?? "cancelled")
          : outcome === "timeout-unknown"
            ? "delivery-unknown"
            : outcome === "invalid-target" ||
                outcome === "auth-failed" ||
                outcome === "content-rejected"
              ? "rejected"
              : null
    const retryable =
      outcome === "network-error" || outcome === "rate-limited" || outcome === "internal-error"

    const db = getDb()
    if (db !== initialDb) break
    await db.transaction(
      "rw",
      [db.notificationDeliveryIntents, db.notificationDeliveryAttempts],
      async () => {
        await appendDeliveryAttempt(
          {
            intentId: intent.id,
            outcome: preWireTerminal === "rejected" ? "content-rejected" : outcome,
            ...(result.platformMessageId
              ? { receipt: { platformMessageId: result.platformMessageId } }
              : {}),
            ...(result.errorCode
              ? { errorCode: result.errorCode }
              : result.platformCode !== undefined
                ? { errorCode: `feishu-${result.platformCode}` }
                : {}),
            startedAt,
            outboundJobId: intent.id, // no outbound job — self-reference for the log
          },
          db
        )
        if (terminal) {
          await transitionIntent(intent.id, "sending", { status: terminal }, db)
        } else if (retryable && intent.attemptCount + 1 < intent.maxAttempts) {
          const backoff = Math.min(5 * 60 * 1000, 1000 * Math.pow(2, intent.attemptCount))
          await transitionIntent(
            intent.id,
            "sending",
            { status: "queued", nextAttemptAt: now + backoff },
            db
          )
        } else {
          // Out of retries, or a non-retryable outcome with no terminal map —
          // the send genuinely failed.
          await transitionIntent(intent.id, "sending", { status: "failed" }, db)
        }
      }
    )

    if (outcome === "accepted") {
      sent += 1
      if (intent.publicationId) {
        const pub = await getPublication(intent.publicationId)
        if (pub) {
          await commitPublicationRender(pub.id, pub.renderedRevision, {
            platformMessageId: result.platformMessageId,
            acceptedContentHash: intent.payload.contentHash,
          }).catch(() => undefined)
        }
      }
    } else if (terminal === "cancelled" || terminal === "superseded") {
      // Pre-wire revocation prevented any HTTP call; neither sent nor failed.
    } else if (terminal) {
      failed += 1
    } else {
      retried += 1
    }
  }
  return { sent, failed, retried, scanned: pending.length }
}

/** A frozen webhook delivery, ready to commit inside the caller's tx. */
export interface PreparedWebhookDelivery {
  target: NotificationTarget
  payload: NotificationRenderedPayload
  purpose: NotificationPurpose
  category: NotificationCategory
  operationKey: string
  logicalKey?: string
  notificationId?: string
  slotKey?: string
  publicationId?: string
  subscriptionId?: string
  decisionRevision?: number
  policyVersion?: number
  runtimeId?: string
  notBefore?: number
  expiresAt?: number
  /** Target version frozen at prepare — revalidated at commit. */
  expectedTargetVersion: number
  /** Subscription version frozen at prepare — revalidated at commit. */
  expectedSubscriptionVersion?: number
}

/**
 * Transaction-EXTERNAL prepare for the webhook lane — the mirror of
 * `prepareGovernedNotificationDelivery`. Validates the target + subscription,
 * freezes their versions, and runs the SAME PII gate the governed lane runs —
 * the most-external lane does not get a weaker content check. Performs no
 * Dexie writes and no platform calls; returns the prepared delivery the
 * commit phase persists atomically.
 */
export async function prepareWebhookNotificationDelivery(input: {
  target: NotificationTarget
  payload: NotificationRenderedPayload
  purpose: NotificationPurpose
  category: NotificationCategory
  operationKey: string
  logicalKey?: string
  notificationId?: string
  slotKey?: string
  publicationId?: string
  subscriptionId?: string
  decisionRevision?: number
  policyVersion?: number
  runtimeId?: string
  personalContext?: PersonalSinkContext
  notBefore?: number
  expiresAt?: number
  /** Optional clock override for expiry validation (defaults to Date.now()). */
  now?: number
  /** Injectable for tests — defaults to the shared deep PII scan. */
  piiGate?: (value: unknown) => boolean
}): Promise<PreparedWebhookDelivery> {
  const { target } = input
  const prepareNow = input.now ?? Date.now()
  if (input.expiresAt !== undefined && input.expiresAt <= prepareNow) {
    throw new NotificationDeliveryRejection("intent-expired", input.operationKey)
  }
  if (target.address.kind !== "feishu-webhook") {
    throw new NotificationDeliveryRejection("target-missing", "webhook-required")
  }
  if (target.deletedAt !== undefined) {
    throw new NotificationDeliveryRejection("target-deleted", target.id)
  }
  if (!target.enabled) {
    throw new NotificationDeliveryRejection("target-disabled", target.id)
  }
  if (target.consent.mode !== "proactive") {
    // One-way webhooks have no inbound conversation identity, so `origin-reply`
    // consent can never prove origin and is unconditionally denied.
    throw new NotificationDeliveryRejection("consent-not-granted", target.consent.mode)
  }

  let expectedSubscriptionVersion: number | undefined
  if (input.subscriptionId) {
    const subscription = await getNotificationSubscription(input.subscriptionId)
    if (!subscription || subscription.deletedAt !== undefined) {
      throw new NotificationDeliveryRejection("subscription-missing", input.subscriptionId)
    }
    if (!subscription.enabled) {
      throw new NotificationDeliveryRejection("subscription-disabled", input.subscriptionId)
    }
    if (!subscription.targetIds.includes(target.id)) {
      throw new NotificationDeliveryRejection("consent-not-granted", "target-not-in-route")
    }
    expectedSubscriptionVersion = subscription.version
  }

  if (input.personalContext) {
    const personal = await checkPersonalSink(
      input.personalContext,
      { kind: "unknown", label: "feishu-webhook" },
      input.payload,
      target.address
    )
    if (personal.outcome !== "allow") {
      throw new NotificationDeliveryRejection(
        "personal-withheld",
        personal.outcome === "withhold" ? personal.reason : "personal-narrow-unsupported"
      )
    }
  }

  // PII gate — the rendered payload (title, body, action labels + refs) is
  // deep-scanned before it can ever reach the one-way webhook.
  const piiGate = input.piiGate ?? hasNoLeakingPiiDeep
  if (!piiGate(input.payload)) {
    throw new NotificationDeliveryRejection("pii-rejected", input.operationKey)
  }

  return {
    ...input,
    expectedTargetVersion: target.version,
    ...(expectedSubscriptionVersion !== undefined ? { expectedSubscriptionVersion } : {}),
  }
}

/**
 * Transaction-INTERNAL persist. Runs inside the caller's transaction on the
 * transaction-bound `txDb`. Unlike the governed connector path there's NO
 * outbound job — the webhook sender owns the send — so the intent lands
 * `prepared` with its frozen payload and the operationKey carries the
 * uniqueness guarantee (same operation ⇒ the unique index throws, which the
 * coordinator treats as already-persisted).
 *
 * Revalidates the target + subscription versions frozen at prepare — a moved
 * or revoked route between plan and commit stops the send (the planner
 * replans on the fresh version), so a disabled subscription can never land a
 * webhook intent it no longer authorizes.
 */
export async function persistWebhookIntentInsideTransaction(
  txDb: CogniaDB,
  input: PreparedWebhookDelivery,
  nowOverride?: number
): Promise<string> {
  const now = nowOverride ?? Date.now()
  if (input.expiresAt !== undefined && input.expiresAt <= now) {
    throw new NotificationDeliveryRejection("intent-expired", input.operationKey)
  }
  const { target } = input

  // Revalidate the versions frozen at prepare — the same commit-time check
  // the governed lane performs, so a route revoked between plan and commit
  // is denied here rather than silently landing.
  const liveTarget = await txDb.notificationTargets.get(target.id)
  if (!liveTarget || liveTarget.deletedAt !== undefined || !liveTarget.enabled) {
    throw new NotificationDeliveryRejection("target-version-moved", target.id)
  }
  if (liveTarget.version !== input.expectedTargetVersion) {
    throw new NotificationDeliveryRejection("target-version-moved", target.id)
  }
  let liveSubMaxPerFact: number | undefined
  if (input.expectedSubscriptionVersion !== undefined && input.subscriptionId) {
    const sub = await txDb.notificationSubscriptions.get(input.subscriptionId)
    if (!sub || sub.deletedAt !== undefined || !sub.enabled) {
      throw new NotificationDeliveryRejection("subscription-version-moved", input.subscriptionId)
    }
    if (sub.version !== input.expectedSubscriptionVersion) {
      throw new NotificationDeliveryRejection("subscription-version-moved", input.subscriptionId)
    }
    liveSubMaxPerFact = sub.maxIntentsPerFact
  }

  const existing = await txDb.notificationDeliveryIntents
    .where("operationKey")
    .equals(input.operationKey)
    .first()
  if (existing) return existing.id

  if (liveSubMaxPerFact !== undefined && input.subscriptionId && input.logicalKey) {
    const siblings = await txDb.notificationDeliveryIntents
      .where("logicalKey")
      .equals(input.logicalKey)
      .toArray()
    const activeForSub = siblings.filter(
      (i) =>
        i.subscriptionId === input.subscriptionId &&
        i.status !== "cancelled" &&
        i.status !== "superseded"
    ).length
    if (activeForSub >= liveSubMaxPerFact) {
      throw new NotificationDeliveryRejection("quota-exceeded", input.subscriptionId)
    }
  }

  const scope = input.runtimeId ? { ...target.scope, runtimeId: input.runtimeId } : target.scope
  const intent: WholeNotificationDeliveryIntent = {
    id: `ndi_${now.toString(36)}_${nanoid(6)}`,
    scopeKey: scopeKeyOf(target.scope),
    scope,
    ...(input.notificationId ? { notificationId: input.notificationId } : {}),
    ...(input.logicalKey ? { logicalKey: input.logicalKey } : {}),
    ...(input.publicationId ? { publicationId: input.publicationId } : {}),
    operationKey: input.operationKey,
    targetId: target.id,
    targetAddress: target.address,
    targetVersion: target.version,
    purpose: input.purpose,
    category: input.category,
    ...(input.slotKey ? { slotKey: input.slotKey } : {}),
    ...(input.subscriptionId ? { subscriptionId: input.subscriptionId } : {}),
    ...(input.expectedSubscriptionVersion !== undefined
      ? { subscriptionVersion: input.expectedSubscriptionVersion }
      : {}),
    ...(input.decisionRevision !== undefined ? { decisionRevision: input.decisionRevision } : {}),
    status: "prepared",
    payload: {
      title: input.payload.title,
      body: input.payload.body,
      level: input.payload.level,
      ...(input.payload.actions ? { actions: input.payload.actions } : {}),
      disclosureLevel: input.payload.disclosureLevel,
      clippedFactCount: input.payload.clippedFactCount,
      contentHash: input.payload.contentHash,
    },
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    ...(input.notBefore !== undefined ? { notBefore: input.notBefore } : {}),
    attemptCount: 0,
    maxAttempts: 5,
    ...(input.policyVersion !== undefined ? { policyVersion: input.policyVersion } : {}),
    createdAt: now,
    updatedAt: now,
  }
  await txDb.notificationDeliveryIntents.add(intent)
  return intent.id
}
