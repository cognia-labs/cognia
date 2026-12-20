// Notification V2 reconciler — the compensatory sweep that survives a lost
// wake, a crashed projector, or an intent stranded mid-send.
//
// The wake signal (`notificationEnqueued`) is a HINT, never the reliability
// mechanism — this sweep is. It runs on a timer, on startup, on reconnect,
// and after every credential change, folding four classes of drift back to
// truth:
//
//   • Due projection work  — `listDueProjectionWork` rows (unclaimed /
//     lease-expired / blocked-due) get claimed + coordinated.
//   • Stale sends          — intents stuck `sending` past grace get reconciled
//     from their outbound job's evidence (never re-sent blindly).
//   • Due timers           — quiet-release / digest-flush / escalation /
//     approval-expiry timers that fired while we were down.
//   • Receipt drift        — notification-sourced jobs whose terminal status
//     hasn't projected onto the intent (receipts.ts).
//
// Bounded per pass — the design's "limited batch, not full-history scan".
// A row that fails stays blocked with backoff; it is NOT skipped.

import { getDb } from "@/lib/db/schema"
import { listDueProjectionWork, claimProjectionWork } from "@/lib/db/notification-projection-work"
import { listStaleSendingIntents, transitionIntent } from "@/lib/db/notification-delivery"
import { listDueTimers, fireNotificationTimer, cancelTimersFor } from "@/lib/db/notification-timers"
import { getExecutionRun } from "@/lib/db/execution-runs"
import { getNotificationTarget } from "@/lib/db/notification-targets"
import { listEnabledNotificationSubscriptions } from "@/lib/db/notification-subscriptions"
import {
  deleteOutboundJob,
  notifyOutboundEnqueued,
  resolveOutboundJobFollowingReroutes,
} from "@/lib/db/outbound-jobs"
import { coordinateProjectionWork, type EmitCenterRecord } from "./coordinator"
import { reconcileNotificationReceipts, projectOutboundJobReceipt } from "./receipts"
import { flushDigestBucket, completeDigestFlush } from "../policy/aggregation"
import { narrowProfileId, renderDisclosedPayload } from "../result/disclosure"
import { personalContextForExecutionRun } from "./facts"
import {
  prepareGovernedNotificationDelivery,
  persistGovernedNotificationInsideTransaction,
  NotificationDeliveryRejection,
} from "./governed"
import {
  prepareWebhookNotificationDelivery,
  persistWebhookIntentInsideTransaction,
} from "./webhook-sender"
import {
  checkPersonalSink,
  explicitHostPersonalSinkContext,
  mergePersonalSinkContexts,
  unverifiedPersonalSinkContext,
  type PersonalSinkContext,
} from "@/lib/execution/personal-sink"
import { checkConnectorPersonalSink } from "@/lib/execution/personal-delivery"
import type {
  NotificationPolicyContext,
  NotificationCategory,
} from "@cognia/plugin-contract/types/notifications/decision"
import type { NotificationTimer } from "@cognia/plugin-contract/types/notifications/delivery"
import type { NotificationLevel } from "@/types/notifications"
import type { RunResultFact } from "@cognia/plugin-contract/types/notifications/result"

export interface ReconcileResult {
  claimedWork: number
  projectedReceipts: number
  staleSendsRecovered: number
  timersFired: number
  errors: number
}

/** How long a `sending` intent may sit before it's a crashed claim. */
const STALE_SENDING_GRACE_MS = 5 * 60 * 1000
/** Bounded batch per sweep — matches the design's 128-item reconcile cap. */
const SWEEP_BATCH = 128

const LEVEL_RANK: Record<NotificationLevel, number> = {
  info: 0,
  success: 0,
  warning: 1,
  error: 2,
  critical: 3,
}

/**
 * Run ONE reconcile pass for a scope. Claims + coordinates due work, recovers
 * stale sends, fires due timers, projects receipt drift. Returns the counts
 * so the runtime can log + the caller can test the sweep's coverage.
 */
export async function reconcileNotifications(input: {
  /**
   * The scope this reconciler owns — matched as a scopeKey PREFIX, so a
   * host reconciling its `{ns}:{account}` covers every workspace scopeKey
   * it wrote (the worker's own writes, never a foreign account's).
   */
  scopeKey: string
  policy: NotificationPolicyContext
  /** The lease-owner identity this reconciler claims work under. */
  leaseOwner: string
  /** In-app center emitter — forwarded to each coordinated work row. */
  emitCenter?: EmitCenterRecord
  /** Cancellation signal from the owning worker lifecycle. */
  signal?: AbortSignal
  now?: number
  batch?: number
}): Promise<ReconcileResult> {
  const initialDb = getDb()
  const now = input.now ?? Date.now()
  const batch = input.batch ?? SWEEP_BATCH
  const result: ReconcileResult = {
    claimedWork: 0,
    projectedReceipts: 0,
    staleSendsRecovered: 0,
    timersFired: 0,
    errors: 0,
  }
  const isStopped = () => Boolean(input.signal?.aborted) || getDb() !== initialDb
  if (isStopped()) return result

  // 1. Due projection work — claim + coordinate each, bounded. Prefix match
  //    on scopeKey so the account-level sweep covers all its workspace rows.
  const dueWork = (await listDueProjectionWork(now)).filter((w) =>
    w.scopeKey.startsWith(input.scopeKey)
  )
  for (const work of dueWork.slice(0, batch)) {
    if (isStopped()) return result
    try {
      const claimed = await claimProjectionWork(work.subjectKey, input.leaseOwner, now)
      if (!claimed || isStopped()) continue
      await coordinateProjectionWork({
        work: claimed,
        policy: input.policy,
        leaseOwner: input.leaseOwner,
        ...(input.emitCenter ? { emitCenter: input.emitCenter } : {}),
        now,
      })
      result.claimedWork += 1
    } catch {
      result.errors += 1
    }
  }
  if (isStopped()) return result

  // 2. Receipt drift — fold terminal job statuses onto their intents.
  try {
    const receipts = await reconcileNotificationReceipts({
      now,
      limit: batch,
      scopeKey: input.scopeKey,
      signal: input.signal,
    })
    result.projectedReceipts = receipts.projected
  } catch {
    result.errors += 1
  }
  if (isStopped()) return result

  // 3. Stale sends — intents stuck `sending` past grace. Recover from the
  //    job's evidence (project its current status), never re-send blindly.
  const stale = (await listStaleSendingIntents(now - STALE_SENDING_GRACE_MS)).filter((i) =>
    i.scopeKey.startsWith(input.scopeKey)
  )
  for (const intent of stale.slice(0, batch)) {
    if (isStopped()) return result
    try {
      if (!intent.outboundJobId) {
        if (await transitionIntent(intent.id, "sending", { status: "delivery-unknown" })) {
          result.staleSendsRecovered += 1
        }
        continue
      }
      const job =
        (await resolveOutboundJobFollowingReroutes(intent.outboundJobId)) ??
        (await getDb()
          .outboundQueue.where("notificationOperationKey")
          .equals(intent.operationKey)
          .first())
      if (job && (await projectOutboundJobReceipt(job, now))) {
        result.staleSendsRecovered += 1
      }
    } catch {
      result.errors += 1
    }
  }
  if (isStopped()) return result

  // 3b. Expired intents (L10) — unsettled `prepared`/`queued` intents whose
  //     `expiresAt <= now` transition to `expired`, cancel armed timers, and
  //     remove any pending/failed outbound job before it can be sent.
  try {
    const expiredIntents = await initialDb.notificationDeliveryIntents
      .where("status")
      .anyOf("prepared", "queued")
      .filter(
        (i) =>
          i.scopeKey.startsWith(input.scopeKey) && i.expiresAt !== undefined && i.expiresAt <= now
      )
      .limit(batch)
      .toArray()
    for (const intent of expiredIntents) {
      if (isStopped()) return result
      const moved = await transitionIntent(intent.id, ["prepared", "queued"], {
        status: "expired",
      })
      if (!moved) continue
      await cancelTimersFor({ intentId: intent.id }, "expired").catch(() => undefined)
      const job = intent.outboundJobId
        ? await resolveOutboundJobFollowingReroutes(intent.outboundJobId)
        : await initialDb.outboundQueue
            .where("notificationOperationKey")
            .equals(intent.operationKey)
            .first()
      if (job && (job.status === "pending" || job.status === "failed")) {
        await deleteOutboundJob(job.id).catch(() => undefined)
      }
    }
  } catch {
    result.errors += 1
  }
  if (isStopped()) return result

  // 4. Due timers — quiet-release / digest-flush / escalation. Each timer
  //    fires its own effect; a fired timer is marked so it can't double-fire.
  //    Scoped to this account's prefix like the work sweep.
  const timers = (await listDueTimers(now)).filter((t) => t.scopeKey.startsWith(input.scopeKey))
  for (const timer of timers.slice(0, batch)) {
    if (isStopped()) return result
    try {
      await fireTimer(timer, input.policy, now)
      result.timersFired += 1
    } catch {
      result.errors += 1
    }
  }

  return result
}

async function flushDigestTimer(
  timer: NotificationTimer,
  policy: NotificationPolicyContext,
  now: number
): Promise<void> {
  if (!timer.aggregateKey) return
  const members = await flushDigestBucket({ aggregateKey: timer.aggregateKey })
  if (members.length === 0) return
  const bucketOpenedAt = members[0].bucketOpenedAt

  const db = getDb()
  // Resolve target routes recorded on bucket members, or fall back to live
  // aggregate-ruled subscriptions in the bucket's scope.
  const routeSpecs = new Map<
    string,
    { targetId: string; subscriptionId?: string; effectiveProfileId?: string }
  >()
  for (const m of members) {
    if (m.targetId && !routeSpecs.has(m.targetId)) {
      routeSpecs.set(m.targetId, {
        targetId: m.targetId,
        subscriptionId: m.subscriptionId,
        effectiveProfileId: m.effectiveProfileId,
      })
    }
  }
  if (routeSpecs.size === 0) {
    const subs = await listEnabledNotificationSubscriptions(timer.scopeKey)
    for (const sub of subs) {
      if (!sub.rules.some((r) => r.kind === "aggregate")) continue
      for (const targetId of sub.targetIds) {
        if (!routeSpecs.has(targetId)) {
          routeSpecs.set(targetId, {
            targetId,
            subscriptionId: sub.id,
            effectiveProfileId: sub.maxDisclosureProfileId,
          })
        }
      }
    }
  }

  // Merge personal-sink provenance across every member in the digest bucket.
  let mergedPersonal: PersonalSinkContext | undefined
  for (const m of members) {
    let memberCtx: PersonalSinkContext | undefined
    if (m.runId) {
      const run = await getExecutionRun(m.runId)
      memberCtx = run
        ? personalContextForExecutionRun(run).personalContext
        : unverifiedPersonalSinkContext("digest member run unavailable")
    } else if (m.notificationId) {
      const rec = await db.notifications.get(m.notificationId)
      if (rec?.personalContext) memberCtx = rec.personalContext
    }
    if (memberCtx) {
      mergedPersonal = mergedPersonal
        ? mergePersonalSinkContexts(mergedPersonal, memberCtx)
        : memberCtx
    }
  }
  const personalContext = mergedPersonal ?? explicitHostPersonalSinkContext("background-service")

  let highestLevel: NotificationLevel = "info"
  let firstCategory: NotificationCategory = "run.progress"
  const facts: RunResultFact[] = []
  for (const m of members) {
    if (m.level && LEVEL_RANK[m.level] > LEVEL_RANK[highestLevel]) highestLevel = m.level
    if (m.category) firstCategory = m.category
    const line =
      m.title && m.body
        ? `${m.title}: ${m.body}`
        : (m.title ?? m.body ?? m.logicalKey ?? m.notificationId)
    facts.push({
      kind: "outcome",
      text: line,
      classification: m.maxClassification ?? "internal",
    })
  }
  const genericTitle =
    members.length === 1 ? "1 digested notification" : `${members.length} digested notifications`
  const title = members.length === 1 && members[0].title ? members[0].title : genericTitle

  const seenFingerprints = new Set<string>()
  const prepared: {
    governed?: Awaited<ReturnType<typeof prepareGovernedNotificationDelivery>>
    webhook?: Awaited<ReturnType<typeof prepareWebhookNotificationDelivery>>
  }[] = []

  for (const spec of routeSpecs.values()) {
    const target = await getNotificationTarget(spec.targetId)
    if (!target || target.deletedAt !== undefined || !target.enabled) continue
    const fp = target.addressFingerprint || target.id
    if (seenFingerprints.has(fp)) continue
    seenFingerprints.add(fp)

    const profileId = spec.effectiveProfileId
      ? narrowProfileId(spec.effectiveProfileId, target.disclosureProfileId)
      : target.disclosureProfileId
    const payload = renderDisclosedPayload({
      title,
      genericTitle,
      level: highestLevel,
      facts,
      profileId,
    })
    const opKey = `n:digest:${timer.aggregateKey}:${bucketOpenedAt}:${fp}`

    try {
      if (target.address.kind === "feishu-webhook") {
        const personal = await checkPersonalSink(
          personalContext,
          { kind: "unknown", label: "feishu-webhook" },
          payload,
          target.address
        )
        if (personal.outcome !== "allow") continue
        const webhook = await prepareWebhookNotificationDelivery({
          target,
          payload,
          purpose: "digest",
          category: firstCategory,
          operationKey: opKey,
          logicalKey: `digest:${timer.aggregateKey}:${bucketOpenedAt}`,
          subscriptionId: spec.subscriptionId,
          policyVersion: policy.policyVersion,
          personalContext,
        })
        prepared.push({ webhook })
      } else {
        const convKey =
          target.address.conversationKey ?? target.address.deliveryTarget.address.conversationKey
        const personal = await checkConnectorPersonalSink(
          personalContext,
          target.address.adapterId,
          convKey,
          payload,
          { canNarrow: true }
        )
        if (personal.outcome === "withhold") continue
        const g = await prepareGovernedNotificationDelivery({
          targetId: target.id,
          payload,
          purpose: "digest",
          category: firstCategory,
          operationKey: opKey,
          logicalKey: `digest:${timer.aggregateKey}:${bucketOpenedAt}`,
          subscriptionId: spec.subscriptionId,
          policyVersion: policy.policyVersion,
          personalContext,
          executionContext: { automation: "service" },
        })
        prepared.push({ governed: g })
      }
    } catch (err) {
      if (err instanceof NotificationDeliveryRejection) continue
      throw err
    }
  }

  let governedCommitted = 0
  await db.transaction(
    "rw",
    [
      db.notificationDeliveryIntents,
      db.notificationTargets,
      db.notificationSubscriptions,
      db.outboundQueue,
      db.notificationAggregateMembers,
    ],
    async () => {
      for (const item of prepared) {
        if (item.governed) {
          const res = await persistGovernedNotificationInsideTransaction(db, item.governed)
          if (res.intentId) governedCommitted += 1
        } else if (item.webhook) {
          await persistWebhookIntentInsideTransaction(db, item.webhook)
        }
      }
    }
  )
  await completeDigestFlush(
    members.map((m) => m.id),
    now
  )
  if (governedCommitted > 0) notifyOutboundEnqueued()
}

/**
 * Fire one due timer — dispatch on kind. A quiet-release re-queues the
 * deferred fact's intent; a digest-flush renders + commits the bucket's
 * combined digest delivery intent(s) and marks its members flushed.
 */
async function fireTimer(
  timer: NotificationTimer,
  policy: NotificationPolicyContext,
  now: number
): Promise<void> {
  const db = getDb()
  switch (timer.kind) {
    case "quiet-release": {
      if (timer.intentId) {
        let releasedConnectorJob = false
        let expiredJobIdToDelete: string | undefined
        await db.transaction(
          "rw",
          [db.notificationDeliveryIntents, db.outboundQueue],
          async (txDb) => {
            const row = await txDb.notificationDeliveryIntents.get(timer.intentId!)
            if (
              row &&
              (row.status === "queued" || row.status === "prepared") &&
              row.notBefore !== undefined
            ) {
              if (row.expiresAt !== undefined && row.expiresAt <= now) {
                await txDb.notificationDeliveryIntents.put({
                  ...row,
                  status: "expired",
                  notBefore: undefined,
                  updatedAt: now,
                })
                if (row.outboundJobId) {
                  const job = await txDb.outboundQueue.get(row.outboundJobId)
                  if (job && (job.status === "pending" || job.status === "failed")) {
                    expiredJobIdToDelete = job.id
                  }
                }
                return
              }
              await txDb.notificationDeliveryIntents.put({
                ...row,
                notBefore: undefined,
                updatedAt: now,
              })
              if (row.outboundJobId) {
                const job = await txDb.outboundQueue.get(row.outboundJobId)
                if (
                  job &&
                  (job.status === "pending" || job.status === "failed") &&
                  job.nextAttemptAt > now
                ) {
                  await txDb.outboundQueue.update(job.id, { nextAttemptAt: now, updatedAt: now })
                  releasedConnectorJob = true
                }
              }
            }
          }
        )
        if (expiredJobIdToDelete) {
          await deleteOutboundJob(expiredJobIdToDelete).catch(() => undefined)
        }
        if (releasedConnectorJob) notifyOutboundEnqueued()
      }
      break
    }
    case "digest-flush": {
      await flushDigestTimer(timer, policy, now)
      break
    }
    case "escalation":
    case "approval-expiry":
    case "retry":
    case "materiality-recheck": {
      break
    }
  }
  await fireNotificationTimer(timer.id, timer.cancelToken)
}
