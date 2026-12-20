// Notification V2 projection coordinator — the per-work-row orchestrator.
//
// This is the heart of the reliable-commit loop. For ONE claimed
// `notificationProjectionWork` row it consumes the run's event delta since
// `processedRunSeq` (and result revisions since `processedResultRevision`),
// derives each notification fact, plans its external delivery, and commits
// the governed intents + the cursor advance in ONE Dexie transaction per
// event — so the "we consumed up to seq N" fact and the sends it produced
// are atomic. A crash between them leaves neither half; a missed wake is
// recovered by the reconciler's `listDueProjectionWork` sweep.
//
// The split honors the design's transaction boundary:
//   • PLAN   — transaction-external. Read run/events/targets/subscriptions,
//              derive facts, run the pure planner, prepare deliveries. No
//              Dexie writes, no platform calls.
//   • COMMIT — transaction-internal. In ONE `rw` transaction per event:
//              revalidate versions, persist intents + outbound jobs, write
//              policy state / timers, advance the cursor. CAS-guarded on the
//              lease + generation; a moved cursor ⇒ replan, not a stale send.
//
// Per the design, batch progress halts at the first failing event — the
// cursor never skips a failed event (no "advance past the hole").

import { getDb } from "@/lib/db/schema"
import type { ExecutionRun, RunEvent } from "@cognia/plugin-contract/types/execution/run"
import type { NotificationProjectionWork } from "@cognia/plugin-contract/types/notifications/delivery"
import type {
  NotificationPolicyContext,
  NotificationRouteDecision,
} from "@cognia/plugin-contract/types/notifications/decision"
import { getExecutionRun, listExecutionRunEventsRange } from "@/lib/db/execution-runs"
import { getLatestRunResultSummary } from "@/lib/db/run-result-summaries"
import {
  commitProjectionCursorInsideTransaction,
  blockProjectionWork,
} from "@/lib/db/notification-projection-work"
import { getNotificationTarget } from "@/lib/db/notification-targets"
import { notifyOutboundEnqueued } from "@/lib/db/outbound-jobs"
import { armNotificationTimer } from "@/lib/db/notification-timers"
import { resolveNotificationPlan, resolveOriginConversationKeys } from "../policy/resolver"
import {
  deriveFactFromRunEvent,
  personalContextForExecutionRun,
  renderFactForTarget,
  type DerivedNotificationFact,
} from "./facts"
import {
  admitGovernedOutboundJob,
  prepareGovernedNotificationDelivery,
  persistGovernedNotificationInsideTransaction,
  NotificationDeliveryRejection,
  type PreparedNotificationDelivery,
} from "./governed"
import {
  persistWebhookIntentInsideTransaction,
  prepareWebhookNotificationDelivery,
} from "./webhook-sender"
import { listIntentsForLogicalKey } from "@/lib/db/notification-delivery"
import { foldIntoDigest } from "../policy/aggregation"
import { checkPersonalSink } from "@/lib/execution/personal-sink"
import { checkConnectorPersonalSink } from "@/lib/execution/personal-delivery"

class ProjectionCasLostError extends Error {
  constructor() {
    super("projection-cas-lost")
    this.name = "ProjectionCasLostError"
  }
}

/** Retry backoff for a blocked work row — bounded exponential. */
function retryBackoffMs(retryCount: number): number {
  const base = 1_000
  const cap = 5 * 60 * 1000
  return Math.min(cap, base * Math.pow(2, retryCount)) + Math.floor(Math.random() * 250)
}

export interface CoordinateResult {
  /** Whether the work row is now fully consumed. */
  done: boolean
  /** How many events were projected this pass. */
  processedEvents: number
  /** How many governed intents were committed. */
  intentsCommitted: number
  /** Set when the work was blocked (retry scheduled). */
  blocked?: { errorCode: string; retryAt: number }
}

/**
 * Center-record emitter — the in-app notification center is the always-on
 * inbox, so EVERY derived fact lands a record there via the existing ADR-0042
 * `notify()` funnel (which self-gates toast/os/push on quiet hours). Emitted
 * BEFORE the cursor commit: if the center write throws, the event is NOT
 * marked processed and the work row blocks with backoff so the next reconcile
 * pass automatically rebuilds the missing center entry (deduping via factKey).
 */
export type EmitCenterRecord = (input: {
  derived: DerivedNotificationFact
  run: ExecutionRun
}) => void | Promise<void>

/**
 * Process ONE claimed work row. `work` is the row returned by
 * `claimProjectionWork` — the coordinator trusts its lease + generation and
 * re-verifies both inside each commit. On any per-event failure it blocks
 * the row (retry scheduled) and stops; the cursor never skips the hole.
 */
export async function coordinateProjectionWork(input: {
  work: NotificationProjectionWork
  policy: NotificationPolicyContext
  /** Lease owner identity — must match `work.leaseOwner`. */
  leaseOwner: string
  /** Optional in-app center emitter — see `EmitCenterRecord`. */
  emitCenter?: EmitCenterRecord
  now?: number
}): Promise<CoordinateResult> {
  const { work, leaseOwner } = input
  const now = input.now ?? Date.now()
  const subjectKey = work.subjectKey
  const runId = work.runId
  if (!runId) {
    // A non-run subject the projector doesn't yet serve — leave it for the
    // reconciler rather than burn retries on an unknown subject kind.
    return { done: false, processedEvents: 0, intentsCommitted: 0 }
  }

  const run = await getExecutionRun(runId)
  if (!run) {
    // The run vanished (retention). Nothing to project — advance to done.
    const ok = await commitDone(subjectKey, work, leaseOwner)
    return { done: ok, processedEvents: 0, intentsCommitted: 0 }
  }

  // ── PLAN phase (transaction-external) ────────────────────────────────────
  const events = await listExecutionRunEventsRange(runId, work.processedRunSeq, work.desiredRunSeq)
  const resultSummary =
    work.desiredResultRevision > work.processedResultRevision
      ? await getLatestRunResultSummary(runId)
      : undefined

  let processedEvents = 0
  let intentsCommitted = 0
  let cursor = work.processedRunSeq

  // Process events in seq order; each event's sends + cursor advance commit
  // atomically. A failure stops the batch — the cursor stays at the last
  // contiguous success and the row is blocked for retry.
  for (let idx = 0; idx < events.length; idx += 1) {
    const event = events[idx]
    const hasMoreInBatch = idx < events.length - 1 || Boolean(resultSummary)
    try {
      const committed = await commitEventDelivery({
        run,
        event,
        work,
        policy: input.policy,
        leaseOwner,
        emitCenter: input.emitCenter,
        cursorSeq: event.seq,
        keepLease: hasMoreInBatch,
        now,
      })
      if (committed === false) {
        // CAS lost — the cursor/lease moved under us; replan from scratch.
        return { done: false, processedEvents, intentsCommitted }
      }
      intentsCommitted += committed
      cursor = event.seq
      processedEvents += 1
    } catch (err) {
      const code = err instanceof NotificationDeliveryRejection ? err.code : "projection-error"
      const retryAt = now + retryBackoffMs(work.retryCount)
      await blockProjectionWork(subjectKey, leaseOwner, code, retryAt)
      return {
        done: false,
        processedEvents,
        intentsCommitted,
        blocked: { errorCode: code, retryAt },
      }
    }
  }

  // Result revision — a post-terminal summary is its own projection unit.
  if (resultSummary) {
    const ok = await advanceResultCursor(subjectKey, work, leaseOwner, resultSummary.revision)
    if (!ok) return { done: false, processedEvents, intentsCommitted }
  }

  const caughtUp =
    cursor >= work.desiredRunSeq &&
    (resultSummary ? true : work.processedResultRevision >= work.desiredResultRevision)
  return { done: caughtUp, processedEvents, intentsCommitted }
}

async function commitDone(
  subjectKey: string,
  work: NotificationProjectionWork,
  leaseOwner: string
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.notificationProjectionWork, async () =>
    commitProjectionCursorInsideTransaction(db, subjectKey, {
      generation: work.generation,
      leaseOwner,
      processedRunSeq: work.desiredRunSeq,
      processedResultRevision: work.desiredResultRevision,
      keepLease: false,
    })
  )
}

async function advanceResultCursor(
  subjectKey: string,
  work: NotificationProjectionWork,
  leaseOwner: string,
  revision: number
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.notificationProjectionWork, async () =>
    commitProjectionCursorInsideTransaction(db, subjectKey, {
      generation: work.generation,
      leaseOwner,
      processedRunSeq: work.desiredRunSeq,
      processedResultRevision: revision,
      keepLease: false,
    })
  )
}

/**
 * Plan + commit ONE event's external deliveries in a single transaction.
 * Returns the number of intents committed, or `false` when the cursor CAS
 * failed (the caller replans).
 */
async function commitEventDelivery(input: {
  run: ExecutionRun
  event: RunEvent
  work: NotificationProjectionWork
  policy: NotificationPolicyContext
  leaseOwner: string
  emitCenter?: EmitCenterRecord
  cursorSeq: number
  keepLease: boolean
  now: number
}): Promise<number | false> {
  const { run, event, work, policy, leaseOwner, now } = input
  const derived = deriveFactFromRunEvent(run, event)
  const db = getDb()

  // No notifiable signal — just advance the cursor past it.
  if (!derived) {
    return db.transaction("rw", db.notificationProjectionWork, async () => {
      const ok = await commitProjectionCursorInsideTransaction(db, work.subjectKey, {
        generation: work.generation,
        leaseOwner,
        processedRunSeq: input.cursorSeq,
        processedResultRevision: work.processedResultRevision,
        keepLease: input.keepLease,
      })
      return ok ? 0 : false
    })
  }

  // In-app center record — emitted BEFORE cursor advance. If `emitCenter`
  // throws, let the error propagate so `coordinateProjectionWork` blocks the
  // work row WITHOUT advancing `processedRunSeq` (F03 automatic recovery).
  if (input.emitCenter) {
    await input.emitCenter({ derived, run })
  }

  const { personalContext, jobContext } = personalContextForExecutionRun(run)
  const originConversationKeys = await resolveOriginConversationKeys(run.id)
  const enrichedFact = { ...derived.fact, originConversationKeys }

  // Plan — transaction-external. Resolves subscriptions + targets, runs the
  // pure planner, returns the closed decision.
  const priorIntents = await listIntentsForLogicalKey(derived.fact.factKey)
  const decision = await resolveNotificationPlan({
    fact: enrichedFact,
    scopeKey: work.scopeKey,
    policy,
    priorIntents,
    now,
  })

  // Prepare every sendable route — transaction-external prepare freezes the
  // clipped payload + the operation key.
  const preparedRoutes: {
    route: NotificationRouteDecision
    prepared?: Awaited<ReturnType<typeof prepareGovernedNotificationDelivery>>
    webhook?: Awaited<ReturnType<typeof prepareWebhookNotificationDelivery>>
  }[] = []
  for (const route of decision.routes) {
    if (route.kind === "notified" || route.kind === "deferred") {
      const target = await getNotificationTarget(route.targetId)
      if (!target) continue
      const clipped = renderFactForTarget({
        derived,
        profileId: route.effectiveProfileId ?? target.disclosureProfileId,
      })
      const destinationKey = target.addressFingerprint || route.targetId
      const opKey = operationKeyFor(derived.fact.factKey, destinationKey, derived.fact.purpose)
      try {
        if (target.address.kind === "feishu-webhook") {
          const personal = await checkPersonalSink(
            personalContext,
            { kind: "unknown", label: "feishu-webhook" },
            clipped,
            target.address
          )
          if (personal.outcome !== "allow") continue
          const webhook = await prepareWebhookNotificationDelivery({
            target,
            payload: clipped,
            purpose: derived.fact.purpose,
            category: derived.fact.category,
            operationKey: opKey,
            logicalKey: derived.fact.factKey,
            subscriptionId: route.subscriptionId,
            decisionRevision: decision.revision,
            policyVersion: policy.policyVersion,
            runtimeId: run.id,
            personalContext,
            ...(route.deferredUntil !== undefined ? { notBefore: route.deferredUntil } : {}),
            ...(derived.fact.validUntil !== undefined
              ? { expiresAt: derived.fact.validUntil }
              : {}),
            now,
          })
          preparedRoutes.push({ route, webhook })
        } else {
          const convKey =
            target.address.conversationKey ?? target.address.deliveryTarget.address.conversationKey
          const personal = await checkConnectorPersonalSink(
            personalContext,
            target.address.adapterId,
            convKey,
            clipped,
            { canNarrow: true }
          )
          if (personal.outcome === "withhold") continue
          const prepared = await prepareGovernedNotificationDelivery({
            targetId: route.targetId,
            payload: clipped,
            purpose: derived.fact.purpose,
            category: derived.fact.category,
            operationKey: opKey,
            logicalKey: derived.fact.factKey,
            subscriptionId: route.subscriptionId,
            decisionRevision: decision.revision,
            policyVersion: policy.policyVersion,
            runtimeId: run.id,
            originConversationKeys,
            personalContext,
            executionContext: jobContext,
            ...(route.deferredUntil !== undefined ? { notBefore: route.deferredUntil } : {}),
            ...(derived.fact.validUntil !== undefined
              ? { expiresAt: derived.fact.validUntil }
              : {}),
            now,
          })
          preparedRoutes.push({ route, prepared })
        }
      } catch (err) {
        if (err instanceof NotificationDeliveryRejection) continue
        throw err
      }
    } else if (route.kind === "digest") {
      preparedRoutes.push({ route })
    }
  }

  const digestRoutes = preparedRoutes.filter((r) => r.route.kind === "digest")
  const sendable = preparedRoutes.filter((r) => r.prepared !== undefined || r.webhook !== undefined)
  let governedCommitted = 0
  const pendingAdmissions: Array<{
    outboundJobId: string
    executionContext: PreparedNotificationDelivery["executionContext"]
  }> = []

  try {
    const committed = await db.transaction(
      "rw",
      [
        db.notificationProjectionWork,
        db.notificationDeliveryIntents,
        db.notificationTargets,
        db.notificationSubscriptions,
        db.outboundQueue,
        db.notificationAggregateMembers,
        db.notificationTimers,
      ],
      async () => {
        // 1. CAS-check and advance the projection cursor FIRST: if a newer
        //    worker stole the lease or generation bumped, abort the entire
        //    transaction so zero intents, jobs, or timers leak.
        const ok = await commitProjectionCursorInsideTransaction(db, work.subjectKey, {
          generation: work.generation,
          leaseOwner,
          processedRunSeq: input.cursorSeq,
          processedResultRevision: work.processedResultRevision,
          keepLease: input.keepLease,
        })
        if (!ok) throw new ProjectionCasLostError()

        // 2. Fold digest members + arm bucket flush timers inside the same tx.
        for (const { route } of digestRoutes) {
          if (route.aggregateKey) {
            await foldIntoDigest({
              fact: {
                ...derived.fact,
                notificationId: derived.fact.notificationId ?? derived.fact.factKey,
              },
              scopeKey: work.scopeKey,
              aggregateKey: route.aggregateKey,
              route: {
                subscriptionId: route.subscriptionId,
                targetId: route.targetId,
                effectiveProfileId: route.effectiveProfileId,
                title: derived.title,
                body: derived.body,
                maxClassification: derived.maxClassification,
                sessionId: run.sessionId,
              },
              now,
              txDb: db,
            })
          }
        }

        // 3. Persist governed + webhook intents (+ deferred quiet-release timers).
        let count = 0
        for (const { route, prepared, webhook } of sendable) {
          let intentId: string | undefined
          if (prepared) {
            const res = await persistGovernedNotificationInsideTransaction(db, prepared, now)
            if (res.intentId) {
              intentId = res.intentId
              count += 1
              governedCommitted += 1
              if (res.deferredJobAdmission && res.outboundJobId) {
                pendingAdmissions.push({
                  outboundJobId: res.outboundJobId,
                  executionContext: prepared.executionContext,
                })
              }
            }
          } else if (webhook) {
            intentId = await persistWebhookIntentInsideTransaction(db, webhook, now)
            if (intentId) count += 1
          }
          if (intentId && route.deferredUntil !== undefined) {
            await armNotificationTimer(
              {
                scopeKey: work.scopeKey,
                kind: "quiet-release",
                intentId,
                dueAt: route.deferredUntil,
              },
              db
            )
          }
        }
        return count
      }
    )
    for (const adm of pendingAdmissions) {
      await admitGovernedOutboundJob(adm.outboundJobId, adm.executionContext)
    }
    if (governedCommitted > 0) notifyOutboundEnqueued()
    return committed
  } catch (err) {
    if (err instanceof ProjectionCasLostError) return false
    throw err
  }
}

/** The stable operation key for one (fact, target, purpose) delivery op. */
export function operationKeyFor(factKey: string, targetId: string, purpose: string): string {
  return `n:${factKey}:${targetId}:${purpose}`
}
