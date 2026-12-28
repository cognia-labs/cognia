// Notification V2 public API — the operator/producer facade.
//
// Two emission shapes converge here:
//   • Run-event facts — projected by the delivery worker (coordinator), which
//     also emits the center record. Producers never call this for journal
//     events; touching `notificationProjectionWork` in the journal's own
//     commit is the whole wake path.
//   • Manual / system facts — `emitNotification`, the commit-first entry a
//     caller uses for a one-off governed send (a scheduler reminder, a system
//     alert) that isn't journal-sourced but must ride the same durable
//     delivery + policy pipeline.
//
// Everything else is read/manage surface: diagnostics over intents+attempts,
// operator retry/cancel, and the target/subscription CRUD the settings UI
// binds to. No function here re-implements routing — they all delegate to the
// planner, the disclosure renderer, and the governed/webhook persist lanes.

import * as personalSinkHost from "@/lib/execution/personal-sink"
import { nanoid } from "nanoid"
import { getDb } from "@/lib/db/schema"
import { resolvePreferences } from "./preferences"
import { resolveUserTimeZone } from "@/lib/profile/timezone"
import { useSettingsStore } from "@/stores/settings"
import { notificationPolicyContext } from "./policy/context"
import { resolveNotificationScope, scopeKeyFor, type NotificationScopeHint } from "./scope"
import { resolveNotificationPlan } from "./policy/resolver"
import {
  prepareGovernedNotificationDelivery,
  persistGovernedNotificationInsideTransaction,
  NotificationDeliveryRejection,
} from "./delivery/governed"
import {
  persistWebhookIntentInsideTransaction,
  prepareWebhookNotificationDelivery,
} from "./delivery/webhook-sender"
import { renderFactForTarget, type DerivedNotificationFact } from "./delivery/facts"
import { operationKeyFor } from "./delivery/coordinator"
import { foldIntoDigest } from "./policy/aggregation"
import { getNotificationTarget } from "@/lib/db/notification-targets"
import { jobExecutionTables } from "@/lib/db/execution-runs"
import { deleteOutboundJob, notifyOutboundEnqueued, retryOutboundJob } from "@/lib/db/outbound-jobs"
import { armNotificationTimer, cancelTimersFor } from "@/lib/db/notification-timers"
import {
  getDeliveryIntent,
  listAttemptsForIntent,
  listIntentsForLogicalKey,
  listIntentsForRun,
  cancelIntent,
  transitionIntent,
  type NotificationDeliveryIntent,
  type NotificationDeliveryAttempt,
} from "@/lib/db/notification-delivery"
import { isWholeIntent } from "@cognia/plugin-contract/types/notifications/delivery"
import type {
  NotificationDecision,
  NotificationCategory,
  NotificationPurpose,
} from "@cognia/plugin-contract/types/notifications/decision"
import type { NotificationLevel } from "@/types/notifications"
import type { NotificationRenderedPayload } from "@cognia/plugin-contract/types/notifications/result"

// ── Emit ────────────────────────────────────────────────────────────────────

export interface EmitNotificationInput {
  /** Stable fact identity — `{kind}:{id}`; generated when omitted. */
  logicalKey?: string
  category: NotificationCategory
  purpose: NotificationPurpose
  level: NotificationLevel
  /** Producer subsystem label (matches `NotificationSource`). */
  source: string
  title: string
  body?: string
  /** The run this fact belongs to, for `run`-bound subscriptions. */
  runId?: string
  /** The principal the fact is for (defaults to scope account). */
  principalId?: string
  /** Semantic material hash — suppress-if-unchanged input. */
  materialHash?: string
  /** Absolute validity deadline. */
  validUntil?: number
  /** The classification the producer stamped (target clipping reads this). */
  maxClassification?: DerivedNotificationFact["maxClassification"]
  /** Optional scope hint — resolves the authorization domain. */
  scopeHint?: NotificationScopeHint
  /** Idempotency for the WHOLE emit — a retry of this key collapses. */
  operationKey?: string
  now?: number
}

export interface EmitNotificationResult {
  factKey: string
  /** The planner's overall outcome for the fact. */
  outcome: NotificationDecision["outcome"]
  /** Intent ids committed (external targets). */
  intentIds: string[]
  /** The center record id, when the in-app inbox got one. */
  centerRecordId?: string
}

/**
 * Commit-first emit for a non-journal fact. Resolves the scope, mints the
 * durable center record (the always-on inbox), plans external routes, and
 * persists the governed/webhook intents in ONE transaction — so the fact and
 * its sends land atomically. Returns the committed intent ids.
 *
 * External sends go out through the delivery worker's next reconcile/sweep;
 * this function only ever COMMITS (it never performs a platform call).
 */
export async function emitNotification(
  input: EmitNotificationInput,
  host: import("./notify").NotifyHostOptions
): Promise<EmitNotificationResult> {
  const now = input.now ?? Date.now()
  const factKey = input.logicalKey ?? `manual:${nanoid()}`
  const scope = await resolveNotificationScope(input.scopeHint)
  const scopeKey = scopeKeyFor(scope)
  const settings = useSettingsStore.getState().settings
  const prefs = resolvePreferences(settings?.notificationPreferences)
  const policy = notificationPolicyContext(prefs, {
    timezone: resolveUserTimeZone(settings?.profile),
  })

  // The derived-fact shape the disclosure renderer + planner consume.
  const derived: DerivedNotificationFact = {
    fact: {
      factKey,
      category: input.category,
      purpose: input.purpose,
      level: input.level,
      source: input.source,
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.principalId ? { principalId: input.principalId } : {}),
      ...(input.materialHash ? { materialHash: input.materialHash } : {}),
      ...(input.validUntil !== undefined ? { validUntil: input.validUntil } : {}),
      ...(input.maxClassification ? { maxClassification: input.maxClassification } : {}),
    },
    title: input.title,
    body: input.body ?? "",
    maxClassification: input.maxClassification ?? "internal",
  }

  // Center record — the always-on inbox (existing ADR-0042 funnel). The real
  // `notify()` is imported lazily so this module keeps no static sonner/Tauri
  // edge; a center failure never blocks the durable external commit.
  let centerRecordId: string | undefined
  try {
    const { notify } = await import("./runtime")
    centerRecordId = await notify(
      {
        source: (input.source as never) ?? "system",
        level: input.level,
        title: input.title,
        ...(input.body ? { body: input.body } : {}),
        dedupeKey: factKey,
        ...(input.runId
          ? {
              groupKey: input.runId,
              href: `/agent-runs?run=${encodeURIComponent(input.runId)}`,
              sourceRef: { kind: "run", id: input.runId },
            }
          : {}),
        logicalKey: factKey,
        category: input.category,
        directed: input.purpose === "approval-request",
        ...(input.operationKey ? { operationKey: input.operationKey } : {}),
        ...(input.validUntil !== undefined ? { validUntil: input.validUntil } : {}),
        ...(input.scopeHint ? { scopeHint: input.scopeHint } : {}),
      },
      host
    )
    if (centerRecordId) derived.fact.notificationId = centerRecordId
  } catch {
    /* inbox best-effort */
  }

  // Plan + commit external routes.
  const priorIntents = await listIntentsForLogicalKey(factKey)
  const decision = await resolveNotificationPlan({
    fact: derived.fact,
    scopeKey,
    policy,
    priorIntents,
    now,
  })

  const intentIds = await commitFactRoutes({
    personalContext: host.personalContext,
    derived,
    decision,
    scopeKey,
    policyVersion: policy.policyVersion,
    baseOperationKey: input.operationKey,
    now,
  })

  return {
    factKey,
    outcome: decision.outcome,
    intentIds,
    ...(centerRecordId ? { centerRecordId } : {}),
  }
}

/**
 * Shared route-commit used by `emitNotification` and any future non-journal
 * producer. Prepares each sendable route transaction-externally, folds digests
 * outside the send transaction, then commits every intent in ONE `rw` tx.
 * Returns the committed intent ids (a route denied at commit-time is skipped,
 * never silently sent).
 */
export async function commitFactRoutes(input: {
  personalContext: personalSinkHost.PersonalSinkContext
  derived: DerivedNotificationFact
  decision: NotificationDecision
  scopeKey: string
  policyVersion: number
  /** Caller-supplied op-key seed — the emit's own idempotency key. */
  baseOperationKey?: string
  now: number
}): Promise<string[]> {
  const { derived, decision, scopeKey, now } = input
  const db = getDb()

  const prepared: {
    route: (typeof decision.routes)[number]
    governed?: Awaited<ReturnType<typeof prepareGovernedNotificationDelivery>>
    webhook?: Awaited<ReturnType<typeof prepareWebhookNotificationDelivery>>
  }[] = []

  for (const route of decision.routes) {
    if (route.kind === "notified" || route.kind === "deferred") {
      const target = await getNotificationTarget(route.targetId)
      if (!target) continue
      const payload = renderFactForTarget({
        derived,
        // The route's narrowed (route ∩ target) ceiling, not the target's
        // wider profile — a public-capped subscription stays counts-only.
        profileId: route.effectiveProfileId ?? target.disclosureProfileId,
      })
      const personal = await personalSinkHost.checkPersonalSink(
        input.personalContext,
        { kind: "unknown", label: "notification route" },
        payload,
        target.address
      )
      if (personal.outcome !== "allow") continue
      const destinationKey = target.addressFingerprint || route.targetId
      const opKey = input.baseOperationKey
        ? `${input.baseOperationKey}:${destinationKey}:${derived.fact.purpose}`
        : operationKeyFor(derived.fact.factKey, destinationKey, derived.fact.purpose)
      try {
        if (target.address.kind === "feishu-webhook") {
          const webhook = await prepareWebhookNotificationDelivery({
            target,
            payload,
            purpose: derived.fact.purpose,
            category: derived.fact.category,
            operationKey: opKey,
            logicalKey: derived.fact.factKey,
            ...(derived.fact.notificationId ? { notificationId: derived.fact.notificationId } : {}),
            subscriptionId: route.subscriptionId,
            decisionRevision: decision.revision,
            policyVersion: input.policyVersion,
            ...(derived.fact.runId ? { runtimeId: derived.fact.runId } : {}),
            personalContext: input.personalContext,
            ...(route.deferredUntil !== undefined ? { notBefore: route.deferredUntil } : {}),
            ...(derived.fact.validUntil !== undefined
              ? { expiresAt: derived.fact.validUntil }
              : {}),
            now,
          })
          prepared.push({ route, webhook })
        } else {
          const g = await prepareGovernedNotificationDelivery({
            targetId: route.targetId,
            payload,
            purpose: derived.fact.purpose,
            category: derived.fact.category,
            operationKey: opKey,
            logicalKey: derived.fact.factKey,
            ...(derived.fact.notificationId ? { notificationId: derived.fact.notificationId } : {}),
            subscriptionId: route.subscriptionId,
            decisionRevision: decision.revision,
            policyVersion: input.policyVersion,
            ...(derived.fact.runId ? { runtimeId: derived.fact.runId } : {}),
            personalContext: input.personalContext,
            ...(route.deferredUntil !== undefined ? { notBefore: route.deferredUntil } : {}),
            ...(derived.fact.validUntil !== undefined
              ? { expiresAt: derived.fact.validUntil }
              : {}),
            now,
          })
          prepared.push({ route, governed: g })
        }
      } catch (err) {
        if (err instanceof NotificationDeliveryRejection) continue
        throw err
      }
    } else if (route.kind === "digest") {
      prepared.push({ route })
    }
  }

  for (const { route } of prepared.filter((p) => p.route.kind === "digest")) {
    if (route.aggregateKey) {
      await foldIntoDigest({
        fact: {
          ...derived.fact,
          notificationId: derived.fact.notificationId ?? derived.fact.factKey,
        },
        scopeKey,
        aggregateKey: route.aggregateKey,
        route: {
          subscriptionId: route.subscriptionId,
          targetId: route.targetId,
          effectiveProfileId: route.effectiveProfileId,
          title: derived.title,
          body: derived.body,
          maxClassification: derived.maxClassification,
        },
        now,
      })
    }
  }

  const sendable = prepared.filter((p) => p.governed !== undefined || p.webhook !== undefined)
  if (sendable.length === 0) return []
  let governedCommitted = 0
  const ids = await db.transaction(
    "rw",
    [
      db.notificationDeliveryIntents,
      db.notificationTargets,
      db.notificationSubscriptions,
      db.outboundQueue,
      db.notificationTimers,
    ],
    async () => {
      const committedIds: string[] = []
      for (const { route, governed, webhook } of sendable) {
        let intentId: string | undefined
        if (governed) {
          const res = await persistGovernedNotificationInsideTransaction(db, governed, now)
          if (res.intentId) {
            intentId = res.intentId
            committedIds.push(res.intentId)
            governedCommitted += 1
          }
        } else if (webhook) {
          const id = await persistWebhookIntentInsideTransaction(db, webhook, now)
          if (id) {
            intentId = id
            committedIds.push(id)
          }
        }
        if (intentId && route.deferredUntil !== undefined) {
          await armNotificationTimer(
            {
              scopeKey,
              kind: "quiet-release",
              intentId,
              dueAt: route.deferredUntil,
            },
            db
          )
        }
      }
      return committedIds
    }
  )
  if (governedCommitted > 0) notifyOutboundEnqueued()
  return ids
}

// ── Preview ─────────────────────────────────────────────────────────────────

/**
 * Dry-run the planner for a fact — returns the closed decision + the rendered
 * per-target payloads WITHOUT persisting any intent or center record. The
 * settings "test notification" path uses this to show what WOULD send where.
 */
export async function previewNotification(input: EmitNotificationInput): Promise<{
  decision: NotificationDecision
  payloads: { targetId: string; payload: NotificationRenderedPayload }[]
}> {
  const now = input.now ?? Date.now()
  const scope = await resolveNotificationScope(input.scopeHint)
  const scopeKey = scopeKeyFor(scope)
  const settings = useSettingsStore.getState().settings
  const prefs = resolvePreferences(settings?.notificationPreferences)
  const policy = notificationPolicyContext(prefs, {
    timezone: resolveUserTimeZone(settings?.profile),
  })
  const derived: DerivedNotificationFact = {
    fact: {
      factKey: input.logicalKey ?? `preview:${nanoid()}`,
      category: input.category,
      purpose: input.purpose,
      level: input.level,
      source: input.source,
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.materialHash ? { materialHash: input.materialHash } : {}),
      ...(input.validUntil !== undefined ? { validUntil: input.validUntil } : {}),
      ...(input.maxClassification ? { maxClassification: input.maxClassification } : {}),
    },
    title: input.title,
    body: input.body ?? "",
    maxClassification: input.maxClassification ?? "internal",
  }
  const priorIntents = await listIntentsForLogicalKey(derived.fact.factKey)
  const decision = await resolveNotificationPlan({
    fact: derived.fact,
    scopeKey,
    policy,
    priorIntents,
    now,
  })
  const payloads: { targetId: string; payload: NotificationRenderedPayload }[] = []
  for (const route of decision.routes) {
    if (route.kind !== "notified" && route.kind !== "deferred") continue
    const target = await getNotificationTarget(route.targetId)
    if (!target) continue
    payloads.push({
      targetId: route.targetId,
      payload: renderFactForTarget({
        derived,
        profileId: route.effectiveProfileId ?? target.disclosureProfileId,
      }),
    })
  }
  return { decision, payloads }
}

// ── Diagnostics ─────────────────────────────────────────────────────────────

export interface NotificationDeliveryDetail {
  intent: NotificationDeliveryIntent
  attempts: NotificationDeliveryAttempt[]
}

/** All intents for one fact's logical key — the diagnostics list. */
export async function listNotificationDeliveries(
  logicalKey: string
): Promise<NotificationDeliveryIntent[]> {
  return listIntentsForLogicalKey(logicalKey)
}

/** All intents serving one run — the run-detail Notifications tab's data. */
export async function listNotificationDeliveriesForRun(
  runId: string
): Promise<NotificationDeliveryIntent[]> {
  return listIntentsForRun(runId)
}

/** One intent + its append-only attempt history. */
export async function getNotificationDeliveryDetail(
  intentId: string
): Promise<NotificationDeliveryDetail | undefined> {
  const intent = await getDeliveryIntent(intentId)
  if (!intent) return undefined
  return { intent, attempts: await listAttemptsForIntent(intentId) }
}

// ── Operator actions ────────────────────────────────────────────────────────

/**
 * Operator retry — re-queue a terminal intent (`failed`, `rejected`, or with
 * explicit `forceUnknown: true`, `delivery-unknown`) for another send pass.
 * When the intent rides the governed connector queue (`outboundJobId`), also
 * resets the dead-lettered/failed `outboundQueue` row and wakes the runner so
 * the retry actually executes on the wire.
 */
export async function retryNotificationDelivery(
  intentId: string,
  opts?: { forceUnknown?: boolean }
): Promise<NotificationDeliveryIntent | undefined> {
  const db = getDb()
  const allowed: readonly NotificationDeliveryIntent["status"][] = opts?.forceUnknown
    ? ["failed", "rejected", "delivery-unknown"]
    : ["failed", "rejected"]
  const moved = await db.transaction(
    "rw",
    [db.notificationDeliveryIntents, db.outboundQueue, ...jobExecutionTables(db)],
    async () => {
      const existing = await db.notificationDeliveryIntents.get(intentId)
      if (!existing || !isWholeIntent(existing) || !allowed.includes(existing.status)) return
      if (existing.outboundJobId) {
        const job = await db.outboundQueue.get(existing.outboundJobId)
        if (
          !job ||
          job.pendingReceipt ||
          !(
            job.status === "failed" ||
            job.status === "deadlettered" ||
            (opts?.forceUnknown && job.status === "delivery_unknown")
          )
        )
          return
        if (!(await retryOutboundJob(job.id, job.status, db))) return
      }
      return transitionIntent(
        intentId,
        allowed,
        {
          status: "queued",
          nextAttemptAt: undefined,
          notBefore: undefined,
          maxAttempts: Math.max(existing.maxAttempts, existing.attemptCount + 5),
        },
        db
      )
    }
  )
  if (moved?.outboundJobId) notifyOutboundEnqueued()
  return moved
}

/**
 * Operator cancel — a `prepared`/`queued`/`sending` intent that hasn't yet
 * committed to a platform is cancelled, its armed timers are disarmed, and
 * any unsent `pending`/`failed` connector queue job is deleted. Late
 * platform receipts still land as append-only attempts (evidence is never lost).
 */
export async function cancelNotificationDelivery(
  intentId: string
): Promise<NotificationDeliveryIntent | undefined> {
  const cancelled = await cancelIntent(intentId)
  if (!cancelled) return undefined
  await cancelTimersFor({ intentId }, "operator-cancel").catch(() => 0)
  if (cancelled.outboundJobId) {
    const job = await getDb().outboundQueue.get(cancelled.outboundJobId)
    if (job && (job.status === "pending" || job.status === "failed") && !job.pendingReceipt) {
      await deleteOutboundJob(job.id).catch(() => undefined)
    }
  }
  return cancelled
}

// ── Management re-exports (settings UI binds here) ──────────────────────────
export {
  upsertNotificationTarget,
  setNotificationTargetEnabled,
  getNotificationTarget,
  listNotificationTargets,
  deleteNotificationTarget,
} from "@/lib/db/notification-targets"
export {
  upsertNotificationSubscription,
  setNotificationSubscriptionEnabled,
  getNotificationSubscription,
  listNotificationSubscriptions,
  deleteNotificationSubscription,
  listSubscriptionsForTarget,
} from "@/lib/db/notification-subscriptions"
