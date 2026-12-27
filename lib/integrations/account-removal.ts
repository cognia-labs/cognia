/** What removing an account would end, read before the person confirms it. */

import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { getDb } from "@/lib/db/schema"
import { listIntegrationIngressDeadletterPage } from "./ingress-client"

export interface IntegrationAccountRemovalImpact {
  /**
   * Events on this device for the account's webhook address. Absent when the
   * queue could not be read: unknown is not zero.
   */
  events?: { waiting: number; deadLetters: number }
  /** Another account receives at the same address, so its events stay for it. */
  sharedAddress: boolean
  /** The service still has a webhook that sends here. Removing the account leaves it there. */
  webhook: boolean
  /** Actions being carried out now, and those that have not started. */
  runningActions: number
  unstartedActions: number
  /** Writes nobody knows the outcome of. They stay on record. */
  unknownWrites: number
}

export async function readIntegrationAccountRemovalImpact(
  account: IntegrationAccountRow
): Promise<IntegrationAccountRemovalImpact> {
  const db = getDb()
  const routeId = account.ingressEndpoint?.routeId
  const [events, sharing, jobs] = await Promise.all([
    listIntegrationIngressDeadletterPage(account.pluginId, account.id, { pageSize: 1 }).then(
      ({ waiting, total }) => ({ waiting, deadLetters: total }),
      () => undefined
    ),
    routeId
      ? db.integrationAccounts
          .filter((row) => row.id !== account.id && row.ingressEndpoint?.routeId === routeId)
          .count()
      : 0,
    db.integrationActionJobs.where("accountId").equals(account.id).toArray(),
  ])
  const inStatus = (...statuses: string[]) =>
    jobs.filter((job) => statuses.includes(job.status)).length
  return {
    events,
    sharedAddress: sharing > 0,
    webhook: routeId !== undefined,
    runningActions: inStatus("running"),
    unstartedActions: inStatus("queued", "awaiting_approval", "retry_wait"),
    unknownWrites: jobs.filter((job) => job.remoteOutcome === "unknown").length,
  }
}
