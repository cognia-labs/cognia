/** Names and states of stored GitHub accounts, without the machinery behind them. */
import type { AuthConnectionRow } from "@/lib/db/auth-connections"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"

/** A person, signed in with their own tokens. */
export const GITHUB_PAT_PROVIDER_ID = "github-pat"
/** An installation of a GitHub App, whose private key signs for short-lived tokens. */
export const GITHUB_APP_PROVIDER_ID = "github-app"
/**
 * A person, signed in through Cognia's own OAuth App on github.com
 * (`github-device-flow.ts`). No integration offers it, so no account has it.
 */
export const GITHUB_OAUTH_PROVIDER_ID = "github-oauth"
export const GITHUB_PLUGIN_ID = "github-delivery"
export const GITHUB_INTEGRATION_ID = "github"
/** Why an account waits for a person: every token it has was refused. */
export const GITHUB_TOKEN_REFUSED = "token-refused"

export const isGithubProvider = (providerId: string) =>
  providerId === GITHUB_PAT_PROVIDER_ID || providerId === GITHUB_APP_PROVIDER_ID

/** Installations of one App have the App in common, whichever server it is on. */
const APP_CLIENT = /^github-app:([1-9]\d*)$/
export const githubAppClientId = (appId: number) => `github-app:${appId}`

/** The number of the App a connection is an installation of. */
export function githubAppIdOf(row: Pick<AuthConnectionRow, "clientId">): number {
  const appId = Number(APP_CLIENT.exec(row.clientId)?.[1])
  if (!Number.isSafeInteger(appId)) throw new Error("The connection is not a GitHub App's")
  return appId
}

/** The check of an account from an earlier version waits because GitHub asked for it. */
export const GITHUB_CHECK_PAUSED = "github-paused"

/** Until when that check waits, for every window and after a restart. */
export function githubCheckPausedUntil(account: Pick<IntegrationAccountRow, "status">): number {
  const { code, rateLimit } = account.status ?? {}
  return code === GITHUB_CHECK_PAUSED ? Date.parse(rateLimit?.retryAt ?? "") || 0 : 0
}

/**
 * An account from before ADR-0287, whose credential is not on a connection yet.
 * A token was stored without asking GitHub whose it is, under a name somebody
 * typed, so nothing uses it until it was checked.
 */
export function isUnverifiedGithubAccount(
  account: Pick<IntegrationAccountRow, "providerId" | "connectionId">
): boolean {
  return isGithubProvider(account.providerId) && !account.connectionId
}
