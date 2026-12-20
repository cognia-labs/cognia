// Dexie CRUD for Notification V2 subscriptions (v227).
//
// A subscription is the explicit route: binding (run/source/scope) → target
// set, with a disclosure ceiling, min level, category/purpose filters and a
// deny-first ruleset. The planner reads the enabled candidate set for a
// scope, matches each subscription's binding against the fact, and evaluates
// the route's rules in order — the DB layer only stores and returns rows;
// matching/evaluation is pure (`lib/notifications/policy/*`).

import { nanoid } from "nanoid"
import { getDb } from "./schema"
import {
  notificationScopeKey,
  parseNotificationScopeKey,
  scopeKeyOf,
} from "@cognia/plugin-contract/types/notifications/scope"
import type { NotificationSubscription } from "@cognia/plugin-contract/types/notifications/subscription"
import { cancelTimersFor } from "./notification-timers"
import { deleteOutboundJob } from "./outbound-jobs"

export type { NotificationSubscription }

/**
 * Exact scope inheritance chain within the SAME namespace and local account:
 *   1. Exact scope (e.g. account + workspace + businessProject)
 *   2. Workspace scope (account + workspace, when businessProject was present)
 *   3. Account scope (account-wide Settings subscriptions, workspaceId absent)
 * Never matches across accounts or namespaces.
 */
export function ancestorNotificationScopeKeys(scopeKey: string): string[] {
  const keys: string[] = [scopeKey]
  const parsed = parseNotificationScopeKey(scopeKey)
  if (!parsed.namespaceId && !parsed.accountId) return keys
  if (parsed.businessProjectId && parsed.workspaceId) {
    const wsKey = notificationScopeKey({
      namespaceId: parsed.namespaceId,
      accountId: parsed.accountId,
      workspaceId: parsed.workspaceId,
    })
    if (!keys.includes(wsKey)) keys.push(wsKey)
  }
  if (parsed.workspaceId || parsed.businessProjectId) {
    const acctKey = notificationScopeKey({
      namespaceId: parsed.namespaceId,
      accountId: parsed.accountId,
    })
    if (!keys.includes(acctKey)) keys.push(acctKey)
  }
  return keys
}

async function revokeUnsettledForSubscription(
  subscriptionId: string,
  status: "cancelled" | "superseded" = "cancelled"
): Promise<void> {
  const db = getDb()
  const now = Date.now()
  const pendingJobIds: string[] = []
  const cancelledIds: string[] = []
  await db.transaction("rw", [db.notificationDeliveryIntents, db.outboundQueue], async () => {
    const intents = await db.notificationDeliveryIntents
      .where("status")
      .anyOf("prepared", "queued")
      .filter((i) => i.subscriptionId === subscriptionId)
      .toArray()
    for (const intent of intents) {
      await db.notificationDeliveryIntents.put({
        ...intent,
        status,
        updatedAt: now,
      })
      cancelledIds.push(intent.id)
      if (intent.outboundJobId) {
        const job = await db.outboundQueue.get(intent.outboundJobId)
        if (job && (job.status === "pending" || job.status === "failed") && !job.pendingReceipt) {
          pendingJobIds.push(job.id)
        }
      }
    }
  })
  await Promise.all([
    ...cancelledIds.map((intentId) =>
      cancelTimersFor({ intentId }, `subscription-${status}`).catch(() => 0)
    ),
    ...pendingJobIds.map((jobId) => deleteOutboundJob(jobId).catch(() => undefined)),
  ])
}

export interface UpsertNotificationSubscriptionInput {
  id?: string
  scope: NotificationSubscription["scope"]
  principalId: string
  binding: NotificationSubscription["binding"]
  targetIds: string[]
  maxDisclosureProfileId: string
  minLevel: NotificationSubscription["minLevel"]
  categories?: NotificationSubscription["categories"]
  purposes?: NotificationSubscription["purposes"]
  enabled: boolean
  rules?: NotificationSubscription["rules"]
  allowedPolicyRuleIds?: string[]
  maxIntentsPerFact?: number
  aggregateKeyTemplate?: string
  createdBy: string
  expectedVersion?: number
}

/** Create or CAS-update a subscription. Throws `subscription-version-conflict`. */
export async function upsertNotificationSubscription(
  input: UpsertNotificationSubscriptionInput
): Promise<NotificationSubscription> {
  const db = getDb()
  const now = Date.now()
  return db
    .transaction("rw", db.notificationSubscriptions, async () => {
      const existing = input.id ? await db.notificationSubscriptions.get(input.id) : undefined
      if (
        input.expectedVersion !== undefined &&
        existing &&
        existing.version !== input.expectedVersion
      ) {
        throw new Error("subscription-version-conflict")
      }
      const categories = "categories" in input ? input.categories : existing?.categories
      const purposes = "purposes" in input ? input.purposes : existing?.purposes
      const rules =
        "rules" in input && input.rules !== undefined ? input.rules : (existing?.rules ?? [])
      const allowedPolicyRuleIds =
        "allowedPolicyRuleIds" in input
          ? input.allowedPolicyRuleIds
          : existing?.allowedPolicyRuleIds
      const maxIntentsPerFact =
        "maxIntentsPerFact" in input ? input.maxIntentsPerFact : existing?.maxIntentsPerFact
      const aggregateKeyTemplate =
        "aggregateKeyTemplate" in input
          ? input.aggregateKeyTemplate
          : existing?.aggregateKeyTemplate
      const disabledNow = existing !== undefined && existing.enabled && !input.enabled
      const next: NotificationSubscription = {
        id: input.id ?? existing?.id ?? nanoid(),
        version: (existing?.version ?? 0) + 1,
        scope: input.scope,
        scopeKey: scopeKeyOf(input.scope),
        principalId: input.principalId,
        binding: input.binding,
        targetIds: input.targetIds,
        maxDisclosureProfileId: input.maxDisclosureProfileId,
        minLevel: input.minLevel,
        ...(categories ? { categories } : {}),
        ...(purposes ? { purposes } : {}),
        enabled: input.enabled,
        enabledKey: input.enabled ? 1 : 0,
        rules,
        ...(allowedPolicyRuleIds ? { allowedPolicyRuleIds } : {}),
        ...(maxIntentsPerFact !== undefined ? { maxIntentsPerFact } : {}),
        ...(aggregateKeyTemplate ? { aggregateKeyTemplate } : {}),
        createdBy: existing?.createdBy ?? input.createdBy,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        ...(existing?.deletedAt ? { deletedAt: existing.deletedAt } : {}),
      }
      await db.notificationSubscriptions.put(next)
      return { next, disabledNow }
    })
    .then(async ({ next, disabledNow }) => {
      if (disabledNow) {
        await revokeUnsettledForSubscription(next.id, "cancelled")
      }
      return next
    })
}

/** Toggle only `enabled` on an existing subscription, preserving all rules/filters/quotas. */
export async function setNotificationSubscriptionEnabled(
  id: string,
  enabled: boolean,
  expectedVersion?: number
): Promise<NotificationSubscription | undefined> {
  const db = getDb()
  const now = Date.now()
  const updated = await db.transaction("rw", db.notificationSubscriptions, async () => {
    const existing = await db.notificationSubscriptions.get(id)
    if (!existing || existing.deletedAt !== undefined) return undefined
    if (expectedVersion !== undefined && existing.version !== expectedVersion) {
      throw new Error("subscription-version-conflict")
    }
    const next: NotificationSubscription = {
      ...existing,
      version: existing.version + 1,
      enabled,
      enabledKey: enabled ? 1 : 0,
      updatedAt: now,
    }
    await db.notificationSubscriptions.put(next)
    return next
  })
  if (updated && !enabled) {
    await revokeUnsettledForSubscription(updated.id, "cancelled")
  }
  return updated
}

export async function getNotificationSubscription(
  id: string
): Promise<NotificationSubscription | undefined> {
  return getDb().notificationSubscriptions.get(id)
}

/**
 * Enabled, non-deleted subscriptions matching a scope or its owning account
 * scope — the planner's route set. Account-wide Settings subscriptions cover
 * workspace runs within the same namespace and local account.
 */
export async function listEnabledNotificationSubscriptions(
  scopeKey: string
): Promise<NotificationSubscription[]> {
  const db = getDb()
  const keys = ancestorNotificationScopeKeys(scopeKey)
  const seen = new Map<string, NotificationSubscription>()
  for (const key of keys) {
    const rows = await db.notificationSubscriptions
      .where("[scopeKey+enabledKey]")
      .equals([key, 1])
      .filter((s) => s.deletedAt === undefined)
      .toArray()
    for (const row of rows) {
      if (!seen.has(row.id)) seen.set(row.id, row)
    }
  }
  return [...seen.values()]
}

/** All non-deleted subscriptions in a scope — management views. */
export async function listNotificationSubscriptions(
  scopeKey: string
): Promise<NotificationSubscription[]> {
  return getDb()
    .notificationSubscriptions.where("scopeKey")
    .equals(scopeKey)
    .filter((s) => s.deletedAt === undefined)
    .toArray()
}

/** Subscriptions that route to a given target — revocation cascade reads. */
export async function listSubscriptionsForTarget(
  scopeKey: string,
  targetId: string
): Promise<NotificationSubscription[]> {
  const allowedKeys = new Set(ancestorNotificationScopeKeys(scopeKey))
  return getDb()
    .notificationSubscriptions.where("targetIds")
    .equals(targetId)
    .filter((s) => allowedKeys.has(s.scopeKey) && s.deletedAt === undefined)
    .toArray()
}

/** Soft-delete — bumps `version` and revokes pending intents/jobs. */
export async function deleteNotificationSubscription(
  id: string,
  expectedVersion?: number
): Promise<void> {
  const db = getDb()
  let deleted = false
  await db.transaction("rw", db.notificationSubscriptions, async () => {
    const existing = await db.notificationSubscriptions.get(id)
    if (!existing) return
    if (expectedVersion !== undefined && existing.version !== expectedVersion) {
      throw new Error("subscription-version-conflict")
    }
    await db.notificationSubscriptions.put({
      ...existing,
      version: existing.version + 1,
      enabled: false,
      enabledKey: 0,
      deletedAt: Date.now(),
      updatedAt: Date.now(),
    })
    deleted = true
  })
  if (deleted) {
    await revokeUnsettledForSubscription(id, "cancelled")
  }
}
