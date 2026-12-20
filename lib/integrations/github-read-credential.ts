/**
 * A read credential for one GitHub repository, from the accounts the user
 * connected in Settings → Connections.
 *
 * The write path (`action-runner.ts`) has always resolved its token from an
 * integration account. The read path — issue mirror and import, PR observation,
 * stack publishing, thread PR watch, review — used to know only `gh auth token`,
 * so a user who followed "connect an account" was still told there was no
 * credential. This is the second source those readers consult first.
 *
 * Host-scoped (ADR-0176): only an account whose configured deployment is the
 * repository's deployment is a candidate. Sending a github.com token to a GHES
 * server, or the reverse, is exactly what the per-account host exists to stop.
 *
 * Order among candidates on the right host:
 *   1. a GitHub App account installed on the repository's owner — an
 *      installation token only reaches the repositories of its installation;
 *   2. a PAT account — scoped to the user, so it reaches whatever they can;
 *   3. any other App account on that host, last, because it most likely does
 *      not cover this owner and would only produce a 404.
 * Accounts that are disabled or whose credential is known revoked are skipped.
 */

import {
  admitPersonalCredential,
  LOCAL_PERSON,
  type PersonalCredentialContext,
  type PersonalCredentialDecision,
} from "@/lib/execution/personal-credential"
import { listAllIntegrationAccounts } from "@/lib/db/integrations"
import { GITHUB_DOT_COM, type GithubHost } from "@/lib/github/host"
import { getProvider } from "@/lib/plugin/auth/auth-provider-registry"
import type { IntegrationAccount } from "@cognia/plugin-contract/types/plugin/plugin-integration"

const GITHUB_PROVIDER_IDS = new Set(["github-app", "github-pat"])

export interface GithubReadCredentialDeps {
  listAccounts: () => Promise<IntegrationAccount[]>
  hostForSession: (sessionId: string) => Promise<GithubHost | undefined>
  resolveToken: (account: IntegrationAccount, host: GithubHost) => Promise<string | null>
}

async function defaultHostForSession(sessionId: string): Promise<GithubHost | undefined> {
  const { githubHostForSession } = await import("./github-auth")
  return githubHostForSession(sessionId)
}

async function defaultResolveToken(
  account: IntegrationAccount,
  host: GithubHost
): Promise<string | null> {
  const provider = getProvider(account.providerId)
  if (!provider?.resolveRequestCredential) return null
  const credential = await provider.resolveRequestCredential(account.authSessionId, {
    connectorAccountId: account.id,
    origin: new URL(host.apiBaseUrl).origin,
  })
  return credential.accessToken || null
}

const DEFAULT_DEPS: GithubReadCredentialDeps = {
  listAccounts: () => listAllIntegrationAccounts(),
  hostForSession: defaultHostForSession,
  resolveToken: defaultResolveToken,
}

function rank(account: IntegrationAccount, owner: string): number {
  if (account.providerId === "github-app") {
    return account.label.trim().toLowerCase() === owner ? 0 : 2
  }
  return 1
}

async function rankedAccountsOnHost(
  repoFullName: string,
  host: GithubHost,
  deps: Pick<GithubReadCredentialDeps, "listAccounts" | "hostForSession">
): Promise<IntegrationAccount[]> {
  const owner = repoFullName.split("/")[0]?.trim().toLowerCase() ?? ""
  const accounts = await deps.listAccounts().catch(() => [] as IntegrationAccount[])
  const eligible: IntegrationAccount[] = []
  for (const account of accounts) {
    if (!GITHUB_PROVIDER_IDS.has(account.providerId)) continue
    if (!account.enabled || account.health === "revoked") continue
    const accountHost = await deps.hostForSession(account.authSessionId).catch(() => undefined)
    // An account whose session cannot be read is not "github.com by default":
    // guessing the host is how a token reaches the wrong server.
    if (!accountHost || accountHost.id !== host.id) continue
    eligible.push(account)
  }
  // Stable: `listAllIntegrationAccounts` is newest-first, and within a rank
  // the most recently configured account stays ahead.
  return eligible
    .map((account, index) => ({ account, index, rank: rank(account, owner) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.account)
}

/**
 * The integration accounts that may read `repoFullName` on `host`, best first.
 * Exported for the co-located test and for callers that report *which*
 * account a read will use.
 */
export async function githubReadAccountsFor(
  repoFullName: string,
  host: GithubHost = GITHUB_DOT_COM,
  deps: Pick<GithubReadCredentialDeps, "listAccounts" | "hostForSession"> = DEFAULT_DEPS,
  credentialContext?: PersonalCredentialContext
): Promise<IntegrationAccount[]> {
  const ranked = await rankedAccountsOnHost(repoFullName, host, deps)
  if (!ranked.some((account) => account.providerId === "github-pat")) return ranked
  const admission = await admitPersonalCredential(credentialContext, {
    source: "github-user",
    person: LOCAL_PERSON,
  })
  return admission.ok ? ranked : ranked.filter((account) => account.providerId !== "github-pat")
}

/**
 * Git access for ONE named account: the deployment it belongs to and a token
 * that deployment issued. A Bot run uses this to clone through the account its
 * installation is bound to, never through whichever credential the machine
 * happens to hold. Throws when the account's host or token cannot be resolved:
 * guessing either is how a token reaches the wrong server.
 */
export async function resolveGithubAccountGitAccess(
  account: IntegrationAccount,
  deps: Pick<GithubReadCredentialDeps, "hostForSession" | "resolveToken"> = DEFAULT_DEPS
): Promise<{ host: GithubHost; token: string }> {
  // Explicit operator-selected Bot credentialBindings remain unchanged until
  // ADR-0243 supplies bound-person consent, scope and needs_setup.
  if (!GITHUB_PROVIDER_IDS.has(account.providerId))
    throw new Error("The bound account is not a GitHub account")
  if (!account.enabled || account.health === "revoked")
    throw new Error("The bound GitHub account is disabled or revoked")
  const host = await deps.hostForSession(account.authSessionId)
  if (!host) throw new Error("The bound GitHub account's deployment is unknown")
  const token = await deps.resolveToken(account, host)
  if (!token) throw new Error("The bound GitHub account has no usable credential")
  return { host, token }
}

/**
 * A token for reading `repoFullName` on `host` from a connected account, or
 * null when no connected account can supply one. Never throws.
 */
export async function resolveGithubReadToken(
  repoFullName: string,
  host: GithubHost = GITHUB_DOT_COM,
  deps: GithubReadCredentialDeps = DEFAULT_DEPS,
  credentialContext?: PersonalCredentialContext
): Promise<string | null> {
  const accounts = await rankedAccountsOnHost(repoFullName, host, deps)
  let patAdmission: Promise<PersonalCredentialDecision> | undefined
  for (const account of accounts) {
    if (account.providerId === "github-pat") {
      patAdmission ??= admitPersonalCredential(credentialContext, {
        source: "github-user",
        person: LOCAL_PERSON,
      })
      if (!(await patAdmission).ok) continue
    }
    const token = await deps.resolveToken(account, host).catch(() => null)
    if (token) return token
  }
  return null
}
