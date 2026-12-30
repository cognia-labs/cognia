/** What removing an account would end, read before the person confirms it. */

import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { getDb } from "@/lib/db/schema"
import { listIntegrationIngressDeadletterPage } from "./ingress-client"

export interface IntegrationAccountRemovalImpact {
  /**
   * Events on this device for the account's webhook addresses. Absent when the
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

/** For every stored account a person sees as one. */
export async function readIntegrationAccountRemovalImpact(
  accounts: readonly IntegrationAccountRow[]
): Promise<IntegrationAccountRemovalImpact> {
  const db = getDb()
  const ids = accounts.map(({ id }) => id)
  // Two of them may receive at one address, whose events are there once.
  const routes = new Map(
    accounts.flatMap((account) =>
      account.ingressEndpoint ? [[account.ingressEndpoint.routeId, account] as const] : []
    )
  )
  const [queues, sharing, jobs] = await Promise.all([
    Promise.all(
      [...routes.values()].map((account) =>
        listIntegrationIngressDeadletterPage(account.pluginId, account.id, { pageSize: 1 })
      )
    ).catch(() => undefined),
    routes.size
      ? db.integrationAccounts
          .filter(
            (row) =>
              !ids.includes(row.id) &&
              row.ingressEndpoint !== undefined &&
              routes.has(row.ingressEndpoint.routeId)
          )
          .count()
      : 0,
    db.integrationActionJobs.where("accountId").anyOf(ids).toArray(),
  ])
  const inStatus = (...statuses: string[]) =>
    jobs.filter((job) => statuses.includes(job.status)).length
  return {
    events: queues?.reduce(
      (sum, { waiting, total }) => ({
        waiting: sum.waiting + waiting,
        deadLetters: sum.deadLetters + total,
      }),
      { waiting: 0, deadLetters: 0 }
    ),
    sharedAddress: sharing > 0,
    webhook: routes.size > 0,
    runningActions: inStatus("running"),
    unstartedActions: inStatus("queued", "awaiting_approval", "retry_wait"),
    unknownWrites: jobs.filter((job) => job.remoteOutcome === "unknown").length,
  }
}
