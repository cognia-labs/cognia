/**
 * Durable access teardown pipeline for external service connections and plugins.
 *
 * Queues cleanup markers transactionally alongside revocation or removal and
 * executes retriable local purges of sync leases, ingress subscriptions,
 * action jobs, connection bindings, and registered derived-data stores.
 */

import { getDb } from "@/lib/db/schema"
import { isIntegrationAccountRemovalPending, removeIntegrationAccount } from "@/lib/db/integrations"
import { getAuthConnection } from "@/lib/db/auth-connections"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { getProvider, removeSession } from "@/lib/plugin/auth/auth-provider-registry"
import { withAuthLock } from "@/lib/plugin/auth/connection-credentials"
import { fenceConnectionSyncLeases } from "./sync-lease"
import {
  listDerivedDataAccounts,
  purgeDerivedData,
  type DerivedDataTarget,
  type DerivedDataPurgeReport,
} from "./derived-data-registry"

const PENDING = "access.cleanup.pending"
const cleanupId = (target: DerivedDataTarget) => `host-access-cleanup:${JSON.stringify(target)}`

/** Call in the same transaction as the terminal/grant change. No credential material. */
export async function queueAccessTeardown(
  target: DerivedDataTarget,
  options: { removeAccounts?: boolean } = {}
): Promise<void> {
  const previous = await getDb().integrationAudit.get(cleanupId(target))
  await getDb().integrationAudit.put({
    id: cleanupId(target),
    pluginId:
      target.kind === "plugin-data" || target.kind === "integration-account"
        ? target.pluginId
        : target.kind === "consumer"
          ? target.consumerPluginId
          : "__host__",
    integrationId: "__host__",
    kind: PENDING,
    outcome: "succeeded",
    detail: {
      target,
      generation: crypto.randomUUID(),
      removeAccounts: options.removeAccounts || previous?.detail?.removeAccounts === true,
    },
    createdAt: new Date().toISOString(),
  })
}

/** Retriable Host cleanup, after access is gone. Every independent step runs. */
export async function runAccessTeardown(
  target: DerivedDataTarget
): Promise<DerivedDataPurgeReport> {
  return withAuthLock(
    `cognia-access-cleanup:${cleanupId(target)}`,
    () => runQueuedTeardown(target),
    "access-cleanup"
  )
}

async function runQueuedTeardown(target: DerivedDataTarget): Promise<DerivedDataPurgeReport> {
  const db = getDb()
  const queued = await db.integrationAudit.get(cleanupId(target))
  const report: DerivedDataPurgeReport = { purged: [], failed: [] }
  // Another window may have completed it while this caller waited for the
  // lock. Never let a stale invocation erase a freshly consented generation.
  if (!queued) return report
  const step = async (id: string, task: () => Promise<unknown>) => {
    try {
      await task()
      report.purged.push(id)
    } catch {
      report.failed.push(id)
    }
  }
  if (target.kind !== "plugin-data") {
    // A connection's leases also cover its other accounts, which stay.
    if (target.kind !== "integration-account")
      await step("sync-leases", () => fenceConnectionSyncLeases(target.ref))
    await step("integration-background", async () => {
      for (const { id, ingressEndpoint } of await listDerivedDataAccounts(target)) {
        await db.integrationAccounts.update(id, {
          enabled: false,
          ...(ingressEndpoint ? { ingressEndpoint: { ...ingressEndpoint, enabled: false } } : {}),
        })
      }
      const accounts = await listDerivedDataAccounts(target)
      await db.integrationSubscriptions
        .where("accountId")
        .anyOf(accounts.map((account) => account.id))
        .delete()
    })
    await step("integration-actions", async () => {
      const { cancelIntegrationActionJobsForAccounts } =
        await import("@/lib/integrations/action-runner")
      await cancelIntegrationActionJobsForAccounts(
        (await listDerivedDataAccounts(target)).map((account) => account.id)
      )
    })
    if (target.kind !== "integration-account")
      await step("connection-bindings", async () => {
        await db.connectionBindings
          .where("connectionRef")
          .equals(target.ref)
          .filter(
            (row) =>
              target.kind === "connection" || row.consumerPluginId === target.consumerPluginId
          )
          .delete()
      })
  }
  const purge = await purgeDerivedData(target)
  report.purged.push(...purge.purged)
  report.failed.push(...purge.failed)
  if (report.failed.length === 0 && target.kind !== "plugin-data") {
    await step("integration-cursors", async () => {
      for (const account of await listDerivedDataAccounts(target))
        await db.integrationAccounts.update(account.id, { ingressEndpoint: undefined })
    })
  }
  if (report.failed.length === 0 && queued?.detail?.removeAccounts === true) {
    await step("integration-accounts", async () => {
      for (const account of await listDerivedDataAccounts(target)) await removeAccount(account)
    })
  }
  if (report.failed.length === 0 && queued) {
    await db.transaction("rw", db.integrationAudit, async () => {
      const current = await db.integrationAudit.get(queued.id)
      if (current?.detail?.generation === queued.detail?.generation)
        await db.integrationAudit.delete(queued.id)
    })
  }
  return report
}

/** The account's own credential goes first: once the row is gone, nothing names it any more. */
async function removeAccount(account: IntegrationAccountRow): Promise<void> {
  const connection = account.connectionId
    ? await getAuthConnection(account.connectionId)
    : undefined
  // Tokens a person gave this account; another kind of connection is its own service's to end.
  if (!account.connectionId || connection?.keys) {
    const others = await getDb()
      .integrationAccounts.filter(
        (other) =>
          other.id !== account.id &&
          other.providerId === account.providerId &&
          other.authSessionId === account.authSessionId
      )
      .toArray()
    const keeping = await Promise.all(
      others.map(async (other) => !(await isIntegrationAccountRemovalPending(other.id)))
    )
    if (!keeping.includes(true) && connection) {
      const { getConnectionManager } = await import("@/lib/plugin/auth/connection-manager")
      await getConnectionManager().disconnect(connection.id)
    } else if (!keeping.includes(true)) {
      // A Host provider registers a little after start-up, and removing from an
      // unknown provider is a silent no-op that would leave the token behind.
      if (account.providerOwnerPluginId === null && !getProvider(account.providerId))
        throw new Error("Auth provider is not registered yet")
      await removeSession(account.providerId, account.authSessionId)
    }
  }
  // It may have joined a connection while its old credential was taken away,
  // and that connection holds a copy.
  const current = await getDb().integrationAccounts.get(account.id)
  if (current && current.connectionId !== account.connectionId) return removeAccount(current)
  await removeIntegrationAccount(account.pluginId, account.id)
}

/** Retries local cleanup only; it never calls a vendor or revokes again. */
export async function sweepAccessTeardowns(): Promise<void> {
  for (const row of await getDb().integrationAudit.where("kind").equals(PENDING).toArray()) {
    try {
      await runAccessTeardown(row.detail!.target as DerivedDataTarget)
    } catch {
      console.warn("Auth access cleanup retry failed")
    }
  }
}
