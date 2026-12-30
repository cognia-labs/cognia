/**
 * Writers for what GitHub says about an App installation. Each one changes its
 * own fact inside a transaction and nothing a person or another check wrote.
 */

import type { IntegrationAccountStatus } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import type { GithubDeliveryCatchUp, IntegrationAccountRow } from "@/lib/db/integration-types"
import { getDb } from "@/lib/db/schema"

/** What one report about an installation changes on its account. */
export type InstallationReport = Pick<IntegrationAccountRow, "installation"> & {
  status?: IntegrationAccountStatus
}

/** The installation was removed, or its owner suspended it. */
export function unavailableGithubInstallation(
  account: Pick<IntegrationAccountRow, "installation" | "status">,
  state: NonNullable<IntegrationAccountRow["installation"]>,
  checkedAt: string
): InstallationReport {
  if (state === "revoked")
    return {
      installation: "revoked",
      status: {
        ...account.status,
        health: "revoked",
        code: "installation_revoked",
        message: "GitHub App installation access was revoked",
        checkedAt,
        recoveryAction: "reauthorize",
      },
    }
  // A removed installation never comes back under its id.
  if (account.installation === "revoked") return { installation: "revoked" }
  return {
    installation: "suspended",
    status: {
      ...account.status,
      health: "degraded",
      code: "installation_suspended",
      message: "GitHub App installation is suspended",
      checkedAt,
      recoveryAction: "reconnect",
    },
  }
}

export async function reportGithubInstallation(
  accountId: string,
  report: (account: IntegrationAccountRow) => InstallationReport
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.integrationAccounts, async () => {
    const account: IntegrationAccountRow | undefined = await db.integrationAccounts.get(accountId)
    if (!account) return
    const { installation: _before, ...rest } = account
    const { installation, status } = report(account)
    await db.integrationAccounts.put({
      ...rest,
      ...(installation ? { installation } : {}),
      ...(status ? { status, health: status.health } : {}),
      updatedAt: new Date().toISOString(),
    })
  })
}

/** Keep a GitHub App's delivery progress on each of its accounts, and touch nothing else there. */
export async function saveGithubDeliveryCatchUp(
  accountIds: readonly string[],
  deliveryCatchUp: GithubDeliveryCatchUp
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.integrationAccounts, () =>
    Promise.all(accountIds.map((id) => db.integrationAccounts.update(id, { deliveryCatchUp })))
  )
}

/** Record which repositories the installation reaches; `"all"` when it reaches every one. */
export async function setSubscribedRepositoriesReachable(
  accountId: string,
  repositories: ReadonlySet<string> | "all",
  reachable: boolean
): Promise<void> {
  const db = getDb()
  // GitHub compares repository names without case.
  const names = repositories === "all" ? "all" : new Set([...repositories].map(lower))
  await db.transaction("rw", db.integrationSubscriptions, async () => {
    for (const row of await db.integrationSubscriptions
      .where("accountId")
      .equals(accountId)
      .toArray()) {
      if (!row.resourceId || (names !== "all" && !names.has(lower(row.resourceId)))) continue
      if (Boolean(row.resourceRemoved) !== reachable) continue
      const { resourceRemoved: _before, ...rest } = row
      await db.integrationSubscriptions.put({
        ...rest,
        ...(reachable ? {} : { resourceRemoved: true as const }),
        updatedAt: new Date().toISOString(),
      })
    }
  })
}

const lower = (name: string) => name.toLowerCase()
