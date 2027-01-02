import type {
  IntegrationAccountStatus,
  IntegrationEventEnvelope,
} from "@cognia/plugin-contract/types/plugin/plugin-integration"
import {
  reportGithubInstallation,
  setSubscribedRepositoriesReachable,
  unavailableGithubInstallation,
  type InstallationReport,
} from "./github-installation-store"
import { GITHUB_TOKEN_REFUSED } from "./github-account"
import { githubInstallationTime } from "./github-app-client"
import { githubPermissionList, missingGithubPermissions } from "./github-app-permissions"
import { forgetGithubInstallation } from "./github-app-tokens"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { getIntegrationAccount, reprojectIntegrationAccountsForPlugin } from "@/lib/db/integrations"

function field(value: unknown, key: string): unknown {
  return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined
}

function repositoryNames(payload: unknown, key: string): Set<string> {
  const value = field(payload, key)
  if (!Array.isArray(value)) return new Set()
  return new Set(
    value.flatMap((repository) => {
      const name = field(repository, "full_name")
      return typeof name === "string" ? [name] : []
    })
  )
}

/** The permissions an event says the installation has, as `name:level`. */
function grantedPermissions(payload: unknown): string[] | undefined {
  const permissions = field(field(payload, "installation"), "permissions")
  return permissions && typeof permissions === "object"
    ? githubPermissionList(permissions as Record<string, unknown>)
    : undefined
}

/** The account's status when the installation itself works: only permissions can be short. */
export function workingInstallationStatus(
  account: IntegrationAccountRow,
  checkedAt: string,
  granted = account.status?.grantedPermissions
): IntegrationAccountStatus {
  const required = account.status?.requiredPermissions ?? []
  const missing = granted ? missingGithubPermissions(required, granted) : []
  return {
    health: missing.length ? "degraded" : "healthy",
    ...(missing.length
      ? {
          code: "permissions_missing",
          message: `Missing permissions: ${missing.join(", ")}`,
          recoveryAction: "review-permissions" as const,
          lastHealthyAt: account.status?.lastHealthyAt,
        }
      : { lastHealthyAt: checkedAt }),
    checkedAt,
    requiredPermissions: account.status?.requiredPermissions,
    grantedPermissions: granted,
    rateLimit: account.status?.rateLimit,
  }
}

/** The same after an event, which says nothing about a key GitHub refused. */
function statusAfterEvent(
  account: IntegrationAccountRow,
  checkedAt: string,
  granted?: string[]
): IntegrationAccountStatus {
  return account.status?.code === GITHUB_TOKEN_REFUSED
    ? { ...account.status, ...(granted ? { grantedPermissions: granted } : {}) }
    : workingInstallationStatus(account, checkedAt, granted)
}

/** What an event says about the installation as a whole, if anything. */
function installationReport(
  event: IntegrationEventEnvelope,
  checkedAt: string
): ((account: IntegrationAccountRow) => InstallationReport) | undefined {
  switch (event.eventType) {
    case "installation.deleted":
      return (account) => unavailableGithubInstallation(account, "revoked", checkedAt)
    case "installation.suspend":
      return (account) => unavailableGithubInstallation(account, "suspended", checkedAt)
    case "installation.unsuspend":
      // A removed installation never comes back under its id.
      return (account) =>
        account.installation === "revoked"
          ? { installation: "revoked" }
          : { status: statusAfterEvent(account, checkedAt) }
    case "installation.new_permissions_accepted":
      return (account) => {
        const granted = grantedPermissions(event.payload)
        if (!account.installation) return { status: statusAfterEvent(account, checkedAt, granted) }
        return {
          installation: account.installation,
          ...(account.status && granted
            ? { status: { ...account.status, grantedPermissions: granted } }
            : {}),
        }
      }
    default:
      return undefined
  }
}

/**
 * Apply what a GitHub App event says about the account's installation. Every
 * event changes only its own fact: suspending, removing a repository and the
 * person's own switch are stored apart and never answer for each other. An
 * event that is replayed or repeated after a later one changes nothing.
 *
 * `github_app_authorization.revoked` is not one of them: it ends a user's
 * sign-in through the App and leaves the installation, whose token this Host
 * uses, as it was.
 */
export async function reconcileGithubLifecycle(event: IntegrationEventEnvelope): Promise<void> {
  if (event.pluginId !== "github-delivery" || event.integrationId !== "github") return
  if (/^installation(?:_repositories)?\./.test(event.eventType)) {
    // The tokens at hand were made for what the installation was before.
    const account = await getIntegrationAccount(event.pluginId, event.accountId)
    if (account?.connectionId) forgetGithubInstallation(account.connectionId)
  }
  const updatedAt = githubInstallationTime(field(event.payload, "installation"))
  const asOf = {
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    receivedAt: event.receivedAt,
  }
  const report = installationReport(event, new Date().toISOString())
  if (report) {
    await reportGithubInstallation(event.accountId, asOf, report)
    await reprojectIntegrationAccountsForPlugin(event.pluginId)
    return
  }
  if (event.eventType === "installation_repositories.removed") {
    await setSubscribedRepositoriesReachable(
      event.accountId,
      repositoryNames(event.payload, "repositories_removed"),
      false,
      asOf
    )
  }
  if (event.eventType === "installation_repositories.added") {
    await setSubscribedRepositoriesReachable(
      event.accountId,
      field(event.payload, "repository_selection") === "all"
        ? "all"
        : repositoryNames(event.payload, "repositories_added"),
      true,
      asOf
    )
  }
}
