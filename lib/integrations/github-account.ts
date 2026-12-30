/** Names and states of stored GitHub accounts, without the machinery behind them. */
import type { IntegrationAccountRow } from "@/lib/db/integration-types"

export const GITHUB_PAT_PROVIDER_ID = "github-pat"
export const GITHUB_PLUGIN_ID = "github-delivery"
export const GITHUB_INTEGRATION_ID = "github"
/** Why an account waits for a person: every token it has was refused. */
export const GITHUB_TOKEN_REFUSED = "token-refused"

/** The check of an account from an earlier version waits because GitHub asked for it. */
export const GITHUB_CHECK_PAUSED = "github-paused"

/** Until when that check waits, for every window and after a restart. */
export function githubCheckPausedUntil(account: Pick<IntegrationAccountRow, "status">): number {
  const { code, rateLimit } = account.status ?? {}
  return code === GITHUB_CHECK_PAUSED ? Date.parse(rateLimit?.retryAt ?? "") || 0 : 0
}

/**
 * An account from before ADR-0287: its token was stored without asking GitHub,
 * and its name is what somebody typed. Nothing uses it until it was checked.
 */
export function isUnverifiedGithubAccount(
  account: Pick<IntegrationAccountRow, "providerId" | "connectionId">
): boolean {
  return account.providerId === GITHUB_PAT_PROVIDER_ID && !account.connectionId
}
