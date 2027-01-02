/**
 * Dexie store for plugin integration accounts, subscriptions, events, and jobs.
 *
 * Persists account credentials and service-connection projections, webhook ingress
 * endpoints, event projection backoff queues, outbound action jobs, and audit logs.
 */

import type {
  IntegrationAccount,
  IntegrationAccountInput,
  IntegrationActionJob,
  IntegrationAuditEntry,
  IntegrationEventEnvelope,
  IntegrationIngressEndpoint,
  IntegrationSubscription,
  IntegrationSubscriptionInput,
} from "@cognia/plugin-contract/types/plugin/plugin-integration"
import {
  validateOutboundRecipientGrants,
  type OutboundRecipientGrant,
} from "@cognia/agent-config-types/action-review"
import Dexie from "dexie"
import { getDb } from "./schema"
import {
  INTEGRATION_PROJECTION_STEPS,
  integrationEventIdentity,
  type IntegrationAccountRow,
  type IntegrationActionJobRow,
  type IntegrationEventRow,
  type IntegrationProjectionState,
  type IntegrationProjectionStep,
  type IntegrationProjectionSteps,
  type IntegrationSubscriptionRow,
} from "./integration-types"
import {
  listServiceConnections,
  putServiceConnection,
  removeServiceConnection,
  hasPendingConnectionCleanup,
  ConnectionAccessCleanupPending,
} from "./external-services"
import { listExternalCapabilities, listExternalServices } from "@/lib/external-services/catalog"
import type { DerivedDataTarget } from "@/lib/external-services/derived-data-registry"
import { sha256Hex } from "@/lib/share/hash"
import { getProvider } from "@/lib/plugin/auth/auth-provider-registry"
import { jobExecutionTables, settleJobExecutionInsideTransaction } from "./execution-runs"

function nowIso(): string {
  return new Date(Date.now()).toISOString()
}

function normalizeApprovedOrigins(origins?: string[]): string[] | undefined {
  if (!origins) return undefined
  return [
    ...new Set(
      origins.map((origin) => {
        const url = new URL(origin)
        if (url.protocol !== "https:") {
          throw new Error(`Integration self-hosted origin "${url.origin}" must use HTTPS`)
        }
        return url.origin
      })
    ),
  ]
}

async function projectIntegrationAccount(account: IntegrationAccount): Promise<void> {
  const services = listExternalServices(account.pluginId)
  for (const service of services) {
    for (const provider of service.definition.providers) {
      if (provider.kind !== "integration" || provider.contributionId !== account.integrationId) {
        continue
      }
      const capabilities = listExternalCapabilities({
        pluginId: account.pluginId,
        serviceId: service.definition.id,
        providerId: provider.id,
      }).map((capability) => ({
        capabilityId: capability.capabilityId,
        operationId: capability.operationId,
        risk: capability.risk,
        inputSchema: capability.inputSchema,
      }))
      const providerFingerprint = await Dexie.waitFor(
        sha256Hex(
          JSON.stringify({
            providerId: account.providerId,
            ...(account.connectionId !== undefined ? { connectionId: account.connectionId } : {}),
            approvedOrigins: account.approvedOrigins ?? [],
            capabilities,
          })
        )
      )
      const id = `integration:${account.id}:${service.definition.id}:${provider.id}`
      const existing = await getDb().serviceConnections.get(id)
      await putServiceConnection({
        id,
        pluginId: account.pluginId,
        serviceId: service.definition.id,
        providerId: provider.id,
        runtimeTargetId: "local",
        accountLabel: account.label,
        status: !account.enabled
          ? "suspended"
          : account.health === "revoked"
            ? "needs-auth"
            : "connected",
        providerFingerprint,
        providerRef: {
          kind: "integration",
          accountId: account.id,
          ...(account.connectionId !== undefined
            ? { authConnectionRef: account.connectionId }
            : {}),
        },
        enabledSurfaces: existing?.enabledSurfaces ?? provider.surfaces,
        createdAt: existing?.createdAt ?? account.createdAt,
        updatedAt: account.updatedAt,
      })
    }
  }
}

const reprojectionListeners = new Set<(pluginId: string) => Promise<void>>()

/** Runs after a plugin's accounts were projected for the operations it has now. */
export function onIntegrationAccountsReprojected(
  listener: (pluginId: string) => Promise<void>
): () => void {
  reprojectionListeners.add(listener)
  return () => void reprojectionListeners.delete(listener)
}

export async function reprojectIntegrationAccountsForPlugin(pluginId: string): Promise<number> {
  const accounts = await getDb().integrationAccounts.where("pluginId").equals(pluginId).toArray()
  await Promise.all(accounts.map(projectIntegrationAccount))
  for (const listener of reprojectionListeners) await listener(pluginId)
  return accounts.length
}

export async function createIntegrationAccount(
  pluginId: string,
  input: IntegrationAccountInput
): Promise<IntegrationAccount> {
  if (
    input.connectionId !== undefined &&
    (typeof input.connectionId !== "string" || !input.connectionId.trim())
  )
    throw new Error("Integration account connection reference is required")
  const now = nowIso()
  const provider = getProvider(input.providerId)
  const row: IntegrationAccount = {
    id: crypto.randomUUID(),
    pluginId,
    integrationId: input.integrationId,
    providerId: input.providerId,
    ...(provider ? { providerOwnerPluginId: provider.pluginId } : {}),
    authSessionId: input.authSessionId,
    ...(input.connectionId !== undefined ? { connectionId: input.connectionId } : {}),
    remoteAccountId: input.remoteAccountId,
    approvedOrigins: normalizeApprovedOrigins(input.approvedOrigins),
    label: input.label,
    enabled: input.enabled ?? true,
    health: "unknown",
    dedicatedAppConfirmed: input.dedicatedAppConfirmed,
    createdAt: now,
    updatedAt: now,
  }
  const db = getDb()
  // Serialize find/create with its projection across tabs and both public
  // entry points. No caller can observe a half-created bound account.
  return db.transaction(
    "rw",
    db.integrationAccounts,
    db.serviceConnections,
    db.integrationAudit,
    async () => {
      if (input.connectionId !== undefined) {
        if (await hasPendingConnectionCleanup(input.connectionId, pluginId))
          throw new ConnectionAccessCleanupPending()
        const existing = await db.integrationAccounts
          .where("[pluginId+integrationId]")
          .equals([pluginId, input.integrationId])
          .filter(
            (account) =>
              account.connectionId === input.connectionId && account.providerId === input.providerId
          )
          .first()
        if (existing) {
          if (await isIntegrationAccountRemovalPending(existing.id))
            throw new IntegrationAccountRemovalPending()
          await projectIntegrationAccount(existing)
          return existing
        }
      } else if (
        await db.integrationAccounts
          .where("[pluginId+integrationId+remoteAccountId]")
          .equals([pluginId, input.integrationId, input.remoteAccountId])
          .first()
      ) {
        // Preserve the old unique-index behavior for legacy callers. Bound
        // accounts use the connection identity rather than a bare principal id.
        throw new Dexie.ConstraintError(
          "Integration account already exists for this remote account"
        )
      }
      await db.integrationAccounts.add(row)
      await projectIntegrationAccount(row)
      return row
    }
  )
}

export async function listIntegrationAccounts(
  pluginId: string,
  integrationId?: string
): Promise<IntegrationAccountRow[]> {
  const rows = integrationId
    ? await getDb()
        .integrationAccounts.where("[pluginId+integrationId]")
        .equals([pluginId, integrationId])
        .toArray()
    : await getDb().integrationAccounts.where("pluginId").equals(pluginId).toArray()
  return rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

/**
 * Every integration account on this device, optionally narrowed to one
 * integration.
 *
 * Deliberately without a plugin id, unlike {@link listIntegrationAccounts}. The
 * caller that needs this is a credential picker: a slot names an INTEGRATION
 * (`github-delivery`), and the account that satisfies it may well have been
 * created by a plugin other than the one asking.
 *
 * A full-table read on purpose. `integrationId` on its own is not an index,
 * and adding one would reset every existing database (`CURRENT_SCHEMA_VERSION`
 * only upgrades upward) to speed up a list a person opens by hand.
 */
export async function listAllIntegrationAccounts(
  filter: { integrationId?: string } = {}
): Promise<IntegrationAccountRow[]> {
  const rows = await getDb().integrationAccounts.toArray()
  const visible = filter.integrationId
    ? rows.filter((row) => row.integrationId === filter.integrationId)
    : rows
  return visible.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export async function getIntegrationAccount(
  pluginId: string,
  integrationAccountId: string
): Promise<IntegrationAccountRow | undefined> {
  const row = await getDb().integrationAccounts.get(integrationAccountId)
  return row?.pluginId === pluginId ? row : undefined
}

export async function updateIntegrationAccount(
  pluginId: string,
  integrationAccountId: string,
  patch: Partial<
    Pick<
      IntegrationAccount,
      "label" | "enabled" | "health" | "status" | "ingressEndpoint" | "dedicatedAppConfirmed"
    >
  >
): Promise<IntegrationAccountRow> {
  const db = getDb()
  const row = await db.transaction("rw", db.integrationAccounts, db.integrationAudit, async () => {
    const existing = await getIntegrationAccount(pluginId, integrationAccountId)
    if (!existing) throw new Error(`Integration account "${integrationAccountId}" was not found`)
    if (
      patch.enabled === true &&
      existing.connectionId &&
      (await hasPendingConnectionCleanup(existing.connectionId, pluginId))
    )
      throw new ConnectionAccessCleanupPending()
    if (patch.enabled === true && (await isIntegrationAccountRemovalPending(integrationAccountId)))
      throw new IntegrationAccountRemovalPending()
    const updated = {
      ...existing,
      ...withoutRecipientList(patch),
      id: existing.id,
      pluginId: existing.pluginId,
      providerOwnerPluginId: existing.providerOwnerPluginId,
      connectionId: existing.connectionId,
      updatedAt: nowIso(),
    }
    await db.integrationAccounts.put(updated)
    return updated
  })
  await projectIntegrationAccount(row)
  return row
}

/**
 * Host migration writer; ordinary account patches cannot change the connection
 * binding. The account stays the one its subscriptions, Bots and jobs name.
 * With `connectionRevision`, what was granted on it stays too: only where its
 * credential is kept has changed, not what a person allowed.
 */
export async function bindIntegrationAccountConnection(
  pluginId: string,
  integrationAccountId: string,
  connectionId: string,
  moved: Partial<
    Pick<
      IntegrationAccountRow,
      | "authSessionId"
      | "providerOwnerPluginId"
      | "remoteAccountId"
      | "label"
      | "connectionKeyId"
      | "accessWhenReady"
    >
  > & { connectionRevision?: number } = {}
): Promise<IntegrationAccountRow> {
  if (typeof connectionId !== "string" || !connectionId.trim())
    throw new Error("Integration account connection reference is required")
  const { connectionRevision, ...patch } = moved
  const db = getDb()
  const projections = () =>
    db.serviceConnections
      .where("pluginId")
      .equals(pluginId)
      .filter(
        ({ providerRef }) =>
          providerRef.kind === "integration" && providerRef.accountId === integrationAccountId
      )
      .toArray()
  return db.transaction(
    "rw",
    db.integrationAccounts,
    db.serviceConnections,
    db.capabilityGrants,
    async () => {
      const existing = await getIntegrationAccount(pluginId, integrationAccountId)
      if (!existing) throw new Error(`Integration account "${integrationAccountId}" was not found`)
      const before = new Map((await projections()).map((row) => [row.id, row.providerFingerprint]))
      const row = { ...existing, ...patch, connectionId, updatedAt: nowIso() }
      await db.integrationAccounts.put(row)
      await projectIntegrationAccount(row)
      if (connectionRevision !== undefined)
        for (const { id, providerFingerprint } of await projections())
          await db.capabilityGrants
            .where("connectionId")
            .equals(id)
            .filter((grant) => grant.providerFingerprint === before.get(id))
            .modify({ providerFingerprint, connectionRevision })
      return row
    }
  )
}

/**
 * The recipient list has its own writer
 * ({@link setIntegrationAccountOutboundRecipients}). The type keeps it out of a
 * patch; a caller that casts past it (a plugin's `updateAccount` passes
 * whatever it is handed) is not a person either.
 */
function withoutRecipientList<T extends object>(patch: T): T {
  if (!("outboundRecipients" in patch)) return patch
  const { outboundRecipients: _dropped, ...rest } = patch as T & { outboundRecipients?: unknown }
  return rest as T
}

/**
 * Replace the repositories any unattended write through this account may reach
 * (ADR-0239): the account's `policy` grant, `integration-account:<id>`.
 * Called only from a person's edit in the integration hub. Every entry is a
 * GitHub repository; an empty list grants nothing.
 */
export async function setIntegrationAccountOutboundRecipients(
  pluginId: string,
  integrationAccountId: string,
  recipients: readonly OutboundRecipientGrant[]
): Promise<IntegrationAccountRow> {
  const errors = validateOutboundRecipientGrants(recipients)
  if (errors.length > 0) throw new Error(`Invalid outbound recipients: ${errors.join("; ")}`)
  for (const grant of recipients) {
    if (grant.recipient.kind !== "repository" || grant.recipient.channel !== "github") {
      throw new Error(
        `Invalid outbound recipients: ${grant.recipient.recipient} is not a GitHub repository`
      )
    }
  }
  const db = getDb()
  return db.transaction("rw", db.integrationAccounts, async () => {
    const existing = await getIntegrationAccount(pluginId, integrationAccountId)
    if (!existing) throw new Error(`Integration account "${integrationAccountId}" was not found`)
    const row: IntegrationAccountRow = {
      ...existing,
      outboundRecipients: recipients.map((grant) => ({
        ...grant,
        recipient: { ...grant.recipient },
      })),
      updatedAt: nowIso(),
    }
    await db.integrationAccounts.put(row)
    return row
  })
}

/** Whether the Host still owes work on removing this account. */
export async function isIntegrationAccountRemovalPending(
  integrationAccountId: string
): Promise<boolean> {
  const pending = await getDb()
    .integrationAudit.where("kind")
    .equals("access.cleanup.pending")
    .filter((row) => {
      const target = row.detail?.target as DerivedDataTarget | undefined
      return target?.kind === "integration-account" && target.accountId === integrationAccountId
    })
    .count()
  return pending > 0
}

/** An account on its way out is not to be switched on or handed out again. */
export class IntegrationAccountRemovalPending extends Error {
  constructor() {
    super("The integration account is being removed")
    this.name = "IntegrationAccountRemovalPending"
  }
}

/** Last step of the Host's account removal; call `deleteIntegrationAccount` for all of it. */
export async function removeIntegrationAccount(
  pluginId: string,
  integrationAccountId: string
): Promise<void> {
  const existing = await getIntegrationAccount(pluginId, integrationAccountId)
  if (!existing) return
  const db = getDb()
  const connections = (await listServiceConnections({ pluginId })).filter(
    (connection) =>
      connection.providerRef.kind === "integration" &&
      connection.providerRef.accountId === integrationAccountId
  )
  // Before the account row: that row is what a retry finds.
  await Promise.all(connections.map((connection) => removeServiceConnection(connection.id)))
  await db.transaction(
    "rw",
    [
      db.integrationAccounts,
      db.integrationSubscriptions,
      db.integrationEvents,
      db.integrationActionJobs,
      db.integrationAudit,
      ...jobExecutionTables(db),
    ],
    async () => {
      await db.integrationAccounts.delete(integrationAccountId)
      await db.integrationSubscriptions.where("accountId").equals(integrationAccountId).delete()
      await db.integrationEvents.where("accountId").equals(integrationAccountId).delete()
      const jobs = await db.integrationActionJobs
        .where("accountId")
        .equals(integrationAccountId)
        .toArray()
      for (const { id } of jobs) {
        const job = await cancelIntegrationActionJobRecord(id, {
          error: "Integration account removed",
        })
        // A write whose outcome nobody knows is the only trace a person has to
        // check the service with. A bound account's jobs are security records.
        if (existing.connectionId || job.remoteOutcome === "unknown") continue
        await settleJobExecutionInsideTransaction(db, `integration:${id}`, "cancelled")
        await db.integrationActionJobs.delete(id)
      }
    }
  )
}

export async function getIntegrationIngressEndpoint(
  pluginId: string,
  integrationAccountId: string
): Promise<IntegrationIngressEndpoint | undefined> {
  return (await getIntegrationAccount(pluginId, integrationAccountId))?.ingressEndpoint
}

export async function ensureIntegrationIngressEndpoint(
  pluginId: string,
  integrationAccountId: string,
  secretHandle: string
): Promise<IntegrationIngressEndpoint> {
  const existing = await getIntegrationIngressEndpoint(pluginId, integrationAccountId)
  if (existing) return existing
  const account = await getIntegrationAccount(pluginId, integrationAccountId)
  if (!account) throw new Error(`Integration account "${integrationAccountId}" was not found`)
  const now = nowIso()
  const endpoint: IntegrationIngressEndpoint = {
    id: crypto.randomUUID(),
    accountId: integrationAccountId,
    routeId: crypto.randomUUID(),
    secretHandle,
    enabled: true,
    createdAt: now,
    updatedAt: now,
  }
  await updateIntegrationAccount(pluginId, integrationAccountId, { ingressEndpoint: endpoint })
  return endpoint
}

/**
 * Subscribe an account to events. Asking again for the same events of the same
 * resource, shown in the same place, resolves with the subscription that is
 * already there, switched on.
 */
export async function createIntegrationSubscription(
  pluginId: string,
  input: IntegrationSubscriptionInput
): Promise<IntegrationSubscription> {
  const account = await getIntegrationAccount(pluginId, input.accountId)
  if (!account || account.integrationId !== input.integrationId) {
    throw new Error(`Integration account "${input.accountId}" does not belong to this integration`)
  }
  const now = nowIso()
  const endpoint = input.ingressSecretHandle
    ? await ensureIntegrationIngressEndpoint(pluginId, input.accountId, input.ingressSecretHandle)
    : undefined
  const row: IntegrationSubscription = {
    id: crypto.randomUUID(),
    pluginId,
    integrationId: input.integrationId,
    accountId: input.accountId,
    resourceKind: input.resourceKind,
    resourceId: input.resourceId,
    eventTypes: [...new Set(input.eventTypes)].sort(),
    inboxProjectionId: input.inboxProjectionId,
    ingressRouteId: endpoint?.routeId,
    ingressSecretHandle: endpoint?.secretHandle,
    enabled: input.enabled ?? true,
    createdAt: now,
    updatedAt: now,
  }
  const same = (other: IntegrationSubscription) =>
    other.pluginId === pluginId &&
    other.resourceKind === row.resourceKind &&
    other.resourceId?.toLowerCase() === row.resourceId?.toLowerCase() &&
    other.inboxProjectionId === row.inboxProjectionId &&
    [...other.eventTypes].sort().join("\n") === row.eventTypes.join("\n")
  const subscriptions = getDb().integrationSubscriptions
  return getDb().transaction("rw", subscriptions, async () => {
    const existing = await subscriptions
      .where("accountId")
      .equals(row.accountId)
      .filter(same)
      .first()
    if (!existing) {
      await subscriptions.add(row)
      return row
    }
    const { ingressRouteId, ingressSecretHandle, enabled } = row
    const kept = {
      ...existing,
      ...(endpoint ? { ingressRouteId, ingressSecretHandle } : {}),
      enabled,
      updatedAt: now,
    }
    await subscriptions.put(kept)
    return kept
  })
}

export async function listIntegrationSubscriptions(
  pluginId: string,
  integrationAccountId?: string
): Promise<IntegrationSubscriptionRow[]> {
  const rows = integrationAccountId
    ? await getDb()
        .integrationSubscriptions.where("accountId")
        .equals(integrationAccountId)
        .toArray()
    : await getDb().integrationSubscriptions.where("pluginId").equals(pluginId).toArray()
  return rows
    .filter((row) => row.pluginId === pluginId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export async function updateIntegrationSubscription(
  pluginId: string,
  subscriptionId: string,
  patch: Partial<Pick<IntegrationSubscription, "enabled" | "inboxProjectionId" | "eventTypes">>
): Promise<IntegrationSubscription> {
  const existing = await getDb().integrationSubscriptions.get(subscriptionId)
  if (!existing || existing.pluginId !== pluginId) {
    throw new Error(`Integration subscription "${subscriptionId}" was not found`)
  }
  const row = { ...existing, ...patch, updatedAt: nowIso() }
  await getDb().integrationSubscriptions.put(row)
  return row
}

export async function removeIntegrationSubscription(
  pluginId: string,
  subscriptionId: string
): Promise<void> {
  const row = await getDb().integrationSubscriptions.get(subscriptionId)
  if (row?.pluginId === pluginId) await getDb().integrationSubscriptions.delete(subscriptionId)
}

/** How long a claimed projection is held before recovery may take it over. */
export const INTEGRATION_PROJECTION_LEASE_MS = 2 * 60 * 1000
/** Attempts before an event's unfinished projections are deadlettered. */
export const INTEGRATION_PROJECTION_MAX_ATTEMPTS = 5
const INTEGRATION_PROJECTION_BASE_BACKOFF_MS = 30_000
/**
 * How long an event waits for its integration's plugin to register. A plugin
 * switched off for a long weekend still gets its events; one that is gone for
 * good leaves a failed delivery a person can see and retry, not a row that
 * waits forever.
 */
export const INTEGRATION_PLUGIN_WAIT_MS = 7 * 24 * 60 * 60 * 1000
/** How long a settled event is kept, and a given-up one can still be retried. */
export const INTEGRATION_EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

function pendingSteps(): IntegrationProjectionSteps {
  return {
    lifecycle: { status: "pending" },
    workflow: { status: "pending" },
    bots: { status: "pending" },
    issues: { status: "pending" },
    inbox: { status: "pending" },
  }
}

/** Move a row to another state; whoever held it before no longer does. */
function withProjectionState(
  row: IntegrationEventRow,
  projectionState: IntegrationProjectionState,
  projectionDueAt?: number
): IntegrationEventRow {
  const { projectionClaim: _claim, projectionDueAt: _due, ...rest } = row
  return {
    ...rest,
    projectionState,
    ...(projectionDueAt !== undefined ? { projectionDueAt } : {}),
  }
}

/** An event a pass holds: only the bearer of `projectionClaim` may record on it. */
export type ClaimedIntegrationEvent = IntegrationEventRow & {
  projectionClaim: string
  projectionSteps: IntegrationProjectionSteps
}

function claimedRow(row: IntegrationEventRow, now: number): ClaimedIntegrationEvent {
  return {
    ...withProjectionState(row, "pending", now + INTEGRATION_PROJECTION_LEASE_MS),
    projectionSteps: row.projectionSteps ?? pendingSteps(),
    projectionClaim: crypto.randomUUID(),
  }
}

export type InsertIntegrationEventResult =
  { inserted: true; row: ClaimedIntegrationEvent } | { inserted: false; row: IntegrationEventRow }

/**
 * Store an event once per {@link integrationEventIdentity}: every event of a
 * delivery is kept, and replaying the delivery adds none.
 *
 * A new row is written already claimed, so the caller projects it now and
 * recovery only takes it over if the caller dies before recording the outcome.
 */
export async function insertIntegrationEvent(
  event: IntegrationEventEnvelope,
  now = Date.now(),
  options: { requireActiveAccount?: boolean } = {}
): Promise<InsertIntegrationEventResult> {
  const db = getDb()
  const { id: eventId, ...envelope } = event
  return db.transaction("rw", db.integrationEvents, db.integrationAccounts, async () => {
    if (options.requireActiveAccount) {
      const account = await db.integrationAccounts.get(event.accountId)
      if (!account?.enabled || account.pluginId !== event.pluginId)
        throw new Error("Integration account unavailable")
    }
    const id = integrationEventIdentity(event)
    const existing = await db.integrationEvents.get(id)
    if (existing) return { inserted: false as const, row: existing }
    const row = claimedRow({ ...envelope, id, eventId, projectionAttempts: 0 }, now)
    await db.integrationEvents.add(row)
    return { inserted: true as const, row }
  })
}

/**
 * Take a stored event for one pass, or `undefined` when it is finished or
 * still held by another pass. The check and the claim share one transaction,
 * and each claim carries a fresh token, so a pass that outlived its lease can
 * no longer record anything.
 *
 * `resume` is for a redelivery by the provider: it also takes an event that
 * waits or was given up on, with a fresh set of attempts.
 */
export async function claimIntegrationEventProjection(
  eventId: string,
  now = Date.now(),
  options: { resume?: boolean } = {}
): Promise<ClaimedIntegrationEvent | undefined> {
  const db = getDb()
  return db.transaction("rw", db.integrationEvents, async () => {
    const row = await db.integrationEvents.get(eventId)
    const state = row?.projectionState
    if (!row || !state || state === "complete") return undefined
    if (state === "pending" ? (row.projectionDueAt ?? 0) > now : !options.resume) return undefined
    const claimed = claimedRow(
      state === "deadletter" ? { ...row, projectionAttempts: 0 } : row,
      now
    )
    await db.integrationEvents.put(claimed)
    return claimed
  })
}

/** The row as `claim` left it, or `undefined` once another pass or a purge has it. */
async function heldIntegrationEvent(
  eventId: string,
  claim: string
): Promise<IntegrationEventRow | undefined> {
  const row = await getDb().integrationEvents.get(eventId)
  return row?.projectionState === "pending" && row.projectionClaim === claim ? row : undefined
}

/**
 * Write one step's state while its pass is still running: its targets, before
 * any of them is dispatched. `false` means the claim is lost and nothing may be
 * dispatched any more.
 */
export async function saveIntegrationEventStep<Step extends IntegrationProjectionStep>(
  eventId: string,
  claim: string,
  step: Step,
  state: IntegrationProjectionSteps[Step]
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.integrationEvents, async () => {
    const row = await heldIntegrationEvent(eventId, claim)
    if (!row) return false
    await db.integrationEvents.put({
      ...row,
      projectionSteps: { ...(row.projectionSteps ?? pendingSteps()), [step]: state },
    })
    return true
  })
}

/**
 * Record one projection pass and release its claim. All steps complete settles
 * the row; otherwise the attempt is charged and the row comes due again on an
 * exponential backoff, until the attempts run out and it is deadlettered. A
 * pass that lost its claim records nothing.
 *
 * `wait` ends a pass that could not go on although nothing failed; see
 * `waiting` in {@link IntegrationProjectionState}.
 */
export async function recordIntegrationEventProjection(
  eventId: string,
  claim: string,
  steps: IntegrationProjectionSteps,
  now = Date.now(),
  wait?: "account" | "plugin"
): Promise<IntegrationEventRow | undefined> {
  const db = getDb()
  return db.transaction("rw", db.integrationEvents, async () => {
    const held = await heldIntegrationEvent(eventId, claim)
    if (!held) return undefined
    const row = { ...held, projectionSteps: steps }
    let next: IntegrationEventRow
    if (INTEGRATION_PROJECTION_STEPS.every((step) => steps[step].status === "complete")) {
      next = withProjectionState(row, "complete")
    } else if (wait) {
      next = withProjectionState(
        row,
        "waiting",
        wait === "plugin" ? now + INTEGRATION_PLUGIN_WAIT_MS : undefined
      )
    } else {
      const attempts = (row.projectionAttempts ?? 0) + 1
      next = {
        ...(attempts >= INTEGRATION_PROJECTION_MAX_ATTEMPTS
          ? withProjectionState(row, "deadletter", now + INTEGRATION_EVENT_RETENTION_MS)
          : withProjectionState(
              row,
              "pending",
              now + INTEGRATION_PROJECTION_BASE_BACKOFF_MS * 2 ** (attempts - 1)
            )),
        projectionAttempts: attempts,
      }
    }
    await db.integrationEvents.put(next)
    return next
  })
}

/** The accounts that have stored events, including ones that no longer exist. */
export async function listIntegrationEventAccounts(): Promise<string[]> {
  return (await getDb().integrationEvents.orderBy("accountId").uniqueKeys()) as string[]
}

/** One account's pending events whose due time has passed, oldest due first. */
export async function listDueIntegrationEventProjections(
  integrationAccountId: string,
  now = Date.now(),
  limit = 100
): Promise<{ id: string; dueAt: number }[]> {
  const due: { id: string; dueAt: number }[] = []
  await getDb()
    .integrationEvents.where("[accountId+projectionState]")
    .equals([integrationAccountId, "pending"])
    .each(({ id, projectionDueAt: dueAt = 0 }) => {
      if (dueAt <= now) due.push({ id, dueAt })
    })
  return due.sort((a, b) => a.dueAt - b.dueAt).slice(0, limit)
}

/**
 * Bring stored events in line with whether their account can receive now, by
 * index and without a claim, so recovery only ever reads events it can work on:
 * what a paused account or an unregistered plugin blocks moves to `waiting`,
 * and an account that receives again makes everything it held due at once.
 * Events that waited out their plugin are given up on; returns those.
 */
export async function reconcileWaitingIntegrationEvents(
  isRegistered: (pluginId: string, integrationId: string) => boolean,
  now = Date.now()
): Promise<IntegrationEventRow[]> {
  const db = getDb()
  const events = db.integrationEvents
  const waitingWithDeadline = () =>
    events
      .where("[projectionState+projectionDueAt]")
      .between(["waiting", Dexie.minKey], ["waiting", Dexie.maxKey])
  for (const { id } of await db.integrationAccounts.toArray()) {
    await db.transaction("rw", db.integrationAccounts, events, async () => {
      const account = await db.integrationAccounts.get(id)
      if (!account) return
      const inState = (state: IntegrationProjectionState) =>
        events.where("[accountId+projectionState]").equals([id, state])
      if (account.enabled && isRegistered(account.pluginId, account.integrationId)) {
        await inState("waiting").modify((row, ref) => {
          ref.value = withProjectionState(row, "pending", now)
        })
        return
      }
      const giveUpAt = account.enabled ? now + INTEGRATION_PLUGIN_WAIT_MS : undefined
      const wait = (row: IntegrationEventRow, ref: { value: IntegrationEventRow }) => {
        ref.value = withProjectionState(row, "waiting", giveUpAt)
      }
      await inState("pending")
        .filter((row) => (row.projectionDueAt ?? 0) <= now)
        .modify(wait)
      // The reason to wait can change while an event waits; only a missing
      // plugin has a deadline.
      if (account.enabled) {
        await inState("waiting")
          .filter((row) => row.projectionDueAt === undefined)
          .modify(wait)
      } else {
        await waitingWithDeadline()
          .filter((row) => row.accountId === id)
          .modify(wait)
      }
    })
  }
  return db.transaction("rw", events, async () => {
    const expired = await events
      .where("[projectionState+projectionDueAt]")
      .between(["waiting", Dexie.minKey], ["waiting", now], true, true)
      .toArray()
    const givenUp = expired.map((row) => ({
      ...withProjectionState(row, "deadletter", now + INTEGRATION_EVENT_RETENTION_MS),
      projectionSteps: withPendingStepError(row.projectionSteps ?? pendingSteps()),
    }))
    await events.bulkPut(givenUp)
    return givenUp
  })
}

/** Every step still owed says the plugin never came. */
function withPendingStepError(steps: IntegrationProjectionSteps): IntegrationProjectionSteps {
  return Object.fromEntries(
    Object.entries(steps).map(([step, state]) => [
      step,
      state.status === "complete" ? state : { ...state, errorCode: "plugin_unavailable" },
    ])
  ) as unknown as IntegrationProjectionSteps
}

/** The latest given-up events, and whether there are more than `limit`. */
export async function listFailedIntegrationEvents(limit: number): Promise<{
  rows: IntegrationEventRow[]
  more: boolean
}> {
  const rows = await getDb()
    .integrationEvents.where("[projectionState+projectionDueAt]")
    .between(["deadletter", Dexie.minKey], ["deadletter", Dexie.maxKey])
    .reverse()
    .limit(limit + 1)
    .toArray()
  return { rows: rows.slice(0, limit), more: rows.length > limit }
}

/**
 * Make a given-up event due again with a fresh set of attempts. Its settled
 * targets stay settled. Returns whether there was one to resume.
 */
export async function requeueFailedIntegrationEvent(
  eventId: string,
  now = Date.now()
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.integrationEvents, async () => {
    const row = await db.integrationEvents.get(eventId)
    if (row?.projectionState !== "deadletter") return false
    await db.integrationEvents.put({
      ...withProjectionState(row, "pending", now),
      projectionAttempts: 0,
    })
    return true
  })
}

export type NewIntegrationActionJob = Omit<
  IntegrationActionJobRow,
  "id" | "createdAt" | "updatedAt"
>

export function isIntegrationActionJobTerminal(status: IntegrationActionJob["status"]): boolean {
  return FINISHED_JOB_STATUSES.includes(status)
}

async function settleIntegrationJobExecution(db: ReturnType<typeof getDb>, jobId: string) {
  const job = await db.integrationActionJobs.get(jobId)
  if (job && !isIntegrationActionJobTerminal(job.status)) return
  await settleJobExecutionInsideTransaction(
    db,
    `integration:${jobId}`,
    !job || job.status === "cancelled"
      ? "cancelled"
      : job.status === "succeeded"
        ? "completed"
        : "failed"
  )
}

/** Repair older terminal/deleted jobs before draining the durable queue. */
export async function reconcileIntegrationJobExecutions(): Promise<void> {
  const db = getDb()
  await db.transaction("rw", [db.integrationActionJobs, ...jobExecutionTables(db)], async () => {
    const runs = await db.executionRuns
      .where("kind")
      .equals("job")
      .filter(
        (run) =>
          run.id.startsWith("execution:job:integration:") &&
          !["completed", "failed", "cancelled"].includes(run.status)
      )
      .toArray()
    for (const run of runs)
      await settleIntegrationJobExecution(db, run.id.slice("execution:job:integration:".length))
  })
}

/** The job an account already has for this idempotency key, if any. */
export async function findIntegrationActionJobByIdempotencyKey(
  integrationAccountId: string,
  idempotencyKey: string
): Promise<IntegrationActionJob | undefined> {
  return getDb()
    .integrationActionJobs.where("[accountId+idempotencyKey]")
    .equals([integrationAccountId, idempotencyKey])
    .first()
}

export async function enqueueIntegrationActionJob(
  input: NewIntegrationActionJob
): Promise<IntegrationActionJob> {
  if (input.idempotencyKey) {
    const existing = await findIntegrationActionJobByIdempotencyKey(
      input.accountId,
      input.idempotencyKey
    )
    if (existing) return existing
  }
  const now = nowIso()
  const row: IntegrationActionJobRow = {
    ...input,
    id: crypto.randomUUID(),
    createdAt: now,
    updatedAt: now,
  }
  await getDb().integrationActionJobs.add(row)
  return row
}

export async function getIntegrationActionJob(
  jobId: string
): Promise<IntegrationActionJob | undefined> {
  return getDb().integrationActionJobs.get(jobId)
}

export async function updateIntegrationActionJob(
  jobId: string,
  patch: Partial<Omit<IntegrationActionJob, "id" | "pluginId" | "createdAt">>,
  condition: {
    claimToken?: string
    statuses?: IntegrationActionJob["status"][]
    audit?: Omit<IntegrationAuditEntry, "id" | "createdAt">
  } = {}
): Promise<IntegrationActionJob> {
  const db = getDb()
  return db.transaction(
    "rw",
    [db.integrationActionJobs, db.integrationAudit, ...jobExecutionTables(db)],
    async () => {
      const existing = await db.integrationActionJobs.get(jobId)
      if (!existing) throw new Error(`Integration action job "${jobId}" was not found`)
      if (
        (condition.claimToken !== undefined &&
          (existing.status !== "running" ||
            existing.claimToken !== condition.claimToken ||
            !existing.claimLeaseExpiresAt ||
            existing.claimLeaseExpiresAt <= nowIso())) ||
        (condition.statuses && !condition.statuses.includes(existing.status)) ||
        existing.status === "cancelled"
      )
        return existing
      const row = { ...existing, ...patch, updatedAt: nowIso() }
      await db.integrationActionJobs.put(row)
      await settleIntegrationJobExecution(db, jobId)
      if (condition.audit) await appendIntegrationAudit(condition.audit)
      return row
    }
  )
}

const CANCELLABLE_JOB_STATUSES: IntegrationActionJob["status"][] = [
  "queued",
  "awaiting_approval",
  "running",
  "retry_wait",
]

/** Cancellation and its audit share the same transaction as the request marker. */
export async function cancelIntegrationActionJobRecord(
  jobId: string,
  patch: Pick<Partial<IntegrationActionJob>, "error" | "outbound" | "remoteOutcome"> = {},
  claimToken?: string
): Promise<IntegrationActionJob> {
  const db = getDb()
  return db.transaction(
    "rw",
    [db.integrationActionJobs, db.integrationAudit, ...jobExecutionTables(db)],
    async () => {
      const job = await db.integrationActionJobs.get(jobId)
      if (!job) throw new Error(`Integration action job "${jobId}" was not found`)
      if (
        !CANCELLABLE_JOB_STATUSES.includes(job.status) ||
        (claimToken !== undefined && (job.status !== "running" || job.claimToken !== claimToken))
      ) {
        await settleIntegrationJobExecution(db, jobId)
        return job
      }
      const cancelled: IntegrationActionJob = {
        ...job,
        ...patch,
        status: "cancelled",
        nextAttemptAt: undefined,
        error: patch.error ?? "Cancelled by user",
        ...(job.remoteWriteStartedAt ||
        (job.status === "running" && job.remoteWriteStartedAt !== null)
          ? { remoteOutcome: "unknown" as const }
          : {}),
        updatedAt: nowIso(),
      }
      await db.integrationActionJobs.put(cancelled)
      await settleIntegrationJobExecution(db, jobId)
      await appendIntegrationAudit({
        pluginId: job.pluginId,
        integrationId: job.integrationId,
        accountId: job.accountId,
        kind: `action.${job.actionId}.cancelled`,
        outcome: "denied",
        detail: {
          jobId,
          ...(cancelled.remoteOutcome ? { remoteOutcome: cancelled.remoteOutcome } : {}),
        },
      })
      return cancelled
    }
  )
}

/** Also covers queued/held work when its plugin is disabled or uninstalled. */
export async function cancelIntegrationActionJobsByPlugin(pluginId: string): Promise<void> {
  const db = getDb()
  await db.transaction(
    "rw",
    [db.integrationActionJobs, db.integrationAudit, ...jobExecutionTables(db)],
    async () => {
      const jobs = await db.integrationActionJobs
        .filter((job) => job.pluginId === pluginId)
        .toArray()
      for (const job of jobs) {
        await cancelIntegrationActionJobRecord(job.id, { error: "Integration plugin unregistered" })
      }
    }
  )
}

export function hasUnknownIntegrationWrite(job: IntegrationActionJob): boolean {
  return (
    job.remoteOutcome === "unknown" ||
    (job.status === "running" && job.remoteWriteStartedAt !== null)
  )
}

/** One durable winner, including retry due-time and crashed executor recovery. */
export async function claimIntegrationActionJob(
  jobId: string,
  options: {
    owner: string
    leaseMs: number
    canClaim?: (job: IntegrationActionJob) => boolean
    /** Whether running the job again finds an earlier write instead of repeating it. */
    looksUpEarlierWrite?: (job: IntegrationActionJob, now: number) => boolean
  },
  now = Date.now()
): Promise<IntegrationActionJob | undefined> {
  const db = getDb()
  return db.transaction(
    "rw",
    [db.integrationActionJobs, db.integrationAudit, ...jobExecutionTables(db)],
    async () => {
      const job = await db.integrationActionJobs.get(jobId)
      if (!job) throw new Error(`Integration action job "${jobId}" was not found`)
      const at = new Date(now).toISOString()
      const unknownWrite = hasUnknownIntegrationWrite(job)
      const settleable = unknownWrite && options.looksUpEarlierWrite?.(job, now)
      if (job.status === "running") {
        if (job.claimLeaseExpiresAt && job.claimLeaseExpiresAt > at) return undefined
        // New claims explicitly persist an unset marker. Missing evidence on a
        // legacy running row cannot prove that no remote write was dispatched.
        // Enqueue deduplication says nothing about remote replay safety.
        if (unknownWrite && !settleable) {
          await cancelIntegrationActionJobRecord(
            jobId,
            {
              error: "Execution lease expired; verify the outcome on the service",
              remoteOutcome: "unknown",
            },
            job.claimToken
          )
          return undefined
        }
      } else if (job.status !== "queued" && job.status !== "retry_wait") return undefined
      if (job.status === "retry_wait" && job.nextAttemptAt && job.nextAttemptAt > at)
        return undefined
      if (job.status === "retry_wait" && unknownWrite && !settleable) {
        // The lookup's window closed while the job waited: a person checks it.
        await updateIntegrationActionJob(jobId, { status: "failed", nextAttemptAt: undefined })
        return undefined
      }
      if (options.canClaim && !options.canClaim(job)) return undefined
      const claimed: IntegrationActionJob = {
        ...job,
        status: "running",
        attempts: job.attempts + 1,
        claimToken: crypto.randomUUID(),
        claimOwner: options.owner,
        claimLeaseExpiresAt: new Date(now + options.leaseMs).toISOString(),
        remoteWriteStartedAt: null,
        remoteOutcome: unknownWrite ? "unknown" : undefined,
        error: undefined,
        nextAttemptAt: undefined,
        updatedAt: at,
      }
      await db.integrationActionJobs.put(claimed)
      if (options.canClaim && !options.canClaim(job)) {
        await db.integrationActionJobs.put(job)
        return undefined
      }
      return claimed
    }
  )
}

/**
 * Ids of the jobs to run now: claims whose lease ran out, then retries by due
 * time, then queued jobs by age. Only the few running rows are read in full.
 */
export async function listDueIntegrationActionJobIds(now = nowIso()): Promise<string[]> {
  const jobs = getDb().integrationActionJobs
  const expired = await jobs
    .where("status")
    .equals("running")
    .filter((row) => !row.claimLeaseExpiresAt || row.claimLeaseExpiresAt <= now)
    .primaryKeys()
  const retries = await jobs
    .where("[status+nextAttemptAt]")
    .between(["retry_wait", Dexie.minKey], ["retry_wait", now], true, true)
    .primaryKeys()
  const queued = await jobs
    .where("[status+createdAt]")
    .between(["queued", Dexie.minKey], ["queued", Dexie.maxKey])
    .primaryKeys()
  return [...expired, ...retries, ...queued]
}

/**
 * Lets the waiting jobs of these accounts run at the next drain. One that
 * waited for something else finds it unchanged and waits again.
 */
export async function wakeIntegrationActionJobs(accountIds: string[], now = nowIso()) {
  await getDb()
    .integrationActionJobs.where("accountId")
    .anyOf(accountIds)
    .filter((job) => job.status === "retry_wait" && !!job.nextAttemptAt && job.nextAttemptAt > now)
    .modify({ nextAttemptAt: now })
}

export async function listIntegrationActionJobAccounts(
  jobIds: string[],
  include?: (job: IntegrationActionJob) => boolean
): Promise<{ id: string; accountId: string }[]> {
  const rows = await getDb().integrationActionJobs.bulkGet(jobIds)
  return rows.flatMap((row) =>
    row && (!include || include(row)) ? [{ id: row.id, accountId: row.accountId }] : []
  )
}

const FINISHED_JOB_STATUSES: IntegrationActionJob["status"][] = [
  "succeeded",
  "failed",
  "deadlettered",
  "cancelled",
]

/** Jobs that wait for a person, jobs still to finish by themselves, and ended ones. */
export type IntegrationJobList = "waiting" | "underway" | "finished"

const JOB_LISTS: Record<IntegrationJobList, IntegrationActionJob["status"][]> = {
  waiting: ["awaiting_approval"],
  underway: ["running", "queued", "retry_wait"],
  finished: FINISHED_JOB_STATUSES,
}

/**
 * The newest jobs of a list, and how many it holds in all. A backlog can have
 * thousands, so only `limit` of them are read. Running jobs come before the
 * ones that wait for their turn.
 */
export async function listIntegrationActionJobs(
  list: IntegrationJobList,
  limit: number
): Promise<{ rows: IntegrationActionJob[]; total: number }> {
  const statuses = JOB_LISTS[list]
  const jobs = getDb().integrationActionJobs
  const pages = await Promise.all(
    statuses.map(async (status) => ({
      // One key range at a time: only then does the database count without reading rows.
      count: await jobs.where("status").equals(status).count(),
      rows: await jobs
        .where("[status+createdAt]")
        .between([status, Dexie.minKey], [status, Dexie.maxKey])
        .reverse()
        .limit(limit)
        .toArray(),
    }))
  )
  const rows = pages.flatMap((page) => page.rows)
  if (list === "finished") rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return { rows: rows.slice(0, limit), total: pages.reduce((sum, page) => sum + page.count, 0) }
}

/** The latest audit entries, newest first. */
export async function listIntegrationAudit(limit = 100): Promise<IntegrationAuditEntry[]> {
  return getDb().integrationAudit.orderBy("createdAt").reverse().limit(limit).toArray()
}

/** Whether anything was ever recorded here, read without loading a row. */
export async function hasIntegrationHistory(): Promise<boolean> {
  const db = getDb()
  const [jobs, audit, events] = await Promise.all(
    [db.integrationActionJobs, db.integrationAudit, db.integrationEvents].map((table) =>
      table.limit(1).primaryKeys()
    )
  )
  return jobs.length + audit.length + events.length > 0
}

export async function appendIntegrationAudit(
  input: Omit<IntegrationAuditEntry, "id" | "createdAt">
): Promise<IntegrationAuditEntry> {
  const row: IntegrationAuditEntry = {
    ...input,
    id: crypto.randomUUID(),
    createdAt: nowIso(),
  }
  await getDb().integrationAudit.add(row)
  return row
}

const DAY_MS = 24 * 60 * 60 * 1000
/**
 * How long a finished job is kept. Its idempotency key is what stops the same
 * write from being queued again, so it has to outlive every way its request can
 * come back: a redelivery, a recovered event and a retried one all end within
 * the event retention ({@link INTEGRATION_EVENT_RETENTION_MS}) of the last one.
 */
const FINISHED_JOB_RETENTION_MS = 90 * DAY_MS
const AUDIT_RETENTION_MS = 90 * DAY_MS

/**
 * Remove settled events. Age alone never drops an event a consumer is still
 * owed, and one that was given up on stays for its whole retry window, counted
 * from the moment it was given up on, not from its arrival.
 */
export async function pruneIntegrationEvents(now = Date.now(), db = getDb()): Promise<number> {
  const events = db.integrationEvents
  const settled = await events
    .where("receivedAt")
    .below(new Date(now - INTEGRATION_EVENT_RETENTION_MS).toISOString())
    .filter((row) => !row.projectionState || row.projectionState === "complete")
    .delete()
  const expired = await events
    .where("[projectionState+projectionDueAt]")
    .between(["deadletter", Dexie.minKey], ["deadletter", now], true, true)
    .delete()
  return settled + expired
}

export async function pruneIntegrationRetention(now = Date.now()): Promise<{
  events: number
  jobs: number
  audit: number
}> {
  const db = getDb()
  const events = await pruneIntegrationEvents(now, db)
  // A write whose outcome nobody knows stays for a person to check, and its
  // key keeps it from being sent again meanwhile.
  const jobs = await db.integrationActionJobs
    .where("updatedAt")
    .below(new Date(now - FINISHED_JOB_RETENTION_MS).toISOString())
    .filter((row) => isIntegrationActionJobTerminal(row.status) && row.remoteOutcome !== "unknown")
    .delete()
  const audit = await db.integrationAudit
    .where("createdAt")
    .below(new Date(now - AUDIT_RETENTION_MS).toISOString())
    // Pending cleanup and uninstall markers are work still owed, not disposable logs.
    .filter(
      (row) => row.kind !== "access.cleanup.pending" && row.kind !== "auth.provider-uninstalling"
    )
    .delete()
  return { events, jobs, audit }
}
