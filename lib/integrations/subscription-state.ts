import type { IntegrationAccountRow, IntegrationSubscriptionRow } from "@/lib/db/integration-types"

/** Why a subscription takes no events. */
export type SubscriptionBlock =
  "paused" | "installationSuspended" | "installationRevoked" | "repositoryRemoved"

/**
 * What keeps a subscription from taking events, or `undefined` when nothing
 * does. The person's switch, the installation and the repository are stored
 * apart and only read together here, so none of them can undo another.
 */
export function subscriptionBlock(
  subscription: Pick<IntegrationSubscriptionRow, "enabled" | "resourceRemoved">,
  account: Pick<IntegrationAccountRow, "installation"> | undefined
): SubscriptionBlock | undefined {
  if (!subscription.enabled) return "paused"
  if (account?.installation === "suspended") return "installationSuspended"
  if (account?.installation === "revoked") return "installationRevoked"
  return subscription.resourceRemoved ? "repositoryRemoved" : undefined
}
