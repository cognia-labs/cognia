/**
 * Which connected GitHub account reads a repository.
 *
 * Host-scoped (ADR-0176): only an account whose configured deployment is the
 * repository's deployment is a candidate. Sending a github.com token to a GHES
 * server, or the reverse, is exactly what the per-account host exists to stop.
 *
 * Order among candidates on the right host:
 *   1. a GitHub App account installed on the repository's owner: an
 *      installation token only reaches the repositories of its installation;
 *   2. a person's account, the one with the best fitting token first;
 *   3. any other App account, because it most likely does not cover this owner
 *      and would only produce a 404;
 *   4. a person's account that can only lend a token for another owner.
 *
 * The first account that fits decides. When GitHub refused its token, nobody
 * else's is used instead (ADR-0287): the person is told.
 */

import {
  admitPersonalCredential,
  LOCAL_PERSON,
  type PersonalCredentialContext,
} from "@/lib/execution/personal-credential"
import { getAuthConnection, type AuthConnectionRow } from "@/lib/db/auth-connections"
import { listAllIntegrationAccounts } from "@/lib/db/integrations"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { GITHUB_DOT_COM, type GithubHost } from "@/lib/github/host"
import { connectionKeyFit } from "@/lib/plugin/auth/connection-keys"
import {
  GITHUB_PAT_PROVIDER_ID,
  isGithubProvider,
  isUnverifiedGithubAccount,
} from "./github-account"
import { githubHostForSession } from "./github-auth"
import {
  GithubAccountUnverified,
  createGithubOctokitFetch,
  githubGitTarget,
  githubRequestTarget,
  needsGithubSignIn,
  openGithubCredential,
  type GithubAuthority,
} from "./github-request"

const isPersons = (account: { providerId: string }) => account.providerId === GITHUB_PAT_PROVIDER_ID

export interface GithubReadCredentialDeps {
  listAccounts: () => Promise<IntegrationAccountRow[]>
  hostForSession: (sessionId: string) => Promise<GithubHost | undefined>
  connection: (ref: string) => Promise<AuthConnectionRow | undefined>
  open: typeof openGithubCredential
}

const DEFAULT_DEPS: GithubReadCredentialDeps = {
  listAccounts: () => listAllIntegrationAccounts(),
  hostForSession: githubHostForSession,
  connection: getAuthConnection,
  open: openGithubCredential,
}

const ownerOf = (repoFullName: string) =>
  repoFullName.split("/")[0]?.trim().toLowerCase() || undefined

async function accountsOnHost(
  host: GithubHost,
  deps: Pick<GithubReadCredentialDeps, "listAccounts" | "hostForSession">
): Promise<{
  accounts: IntegrationAccountRow[]
  /** Its credential cannot be read, so it does not say where it belongs. */
  unplaced?: IntegrationAccountRow
}> {
  const accounts: IntegrationAccountRow[] = []
  let unplaced: IntegrationAccountRow | undefined
  for (const account of await deps.listAccounts()) {
    if (!isGithubProvider(account.providerId)) continue
    // An account whose session cannot be read is not "github.com by default":
    // guessing the host is how a token reaches the wrong server.
    const accountHost = await deps.hostForSession(account.authSessionId).catch(() => undefined)
    if (!accountHost) unplaced ??= account
    else if (accountHost.id === host.id) accounts.push(account)
  }
  return { accounts, ...(unplaced ? { unplaced } : {}) }
}

/** An App that is not installed for the owner reads only what everybody can. */
const OTHER_APP = 4

async function rank(
  account: IntegrationAccountRow,
  owner: string | undefined,
  deps: Pick<GithubReadCredentialDeps, "connection">
): Promise<number> {
  const row = account.connectionId ? await deps.connection(account.connectionId) : undefined
  if (!isPersons(account))
    return (row?.accountLabel ?? account.label).trim().toLowerCase() === owner ? 0 : OTHER_APP
  // A token nobody has checked yet: ask for it before settling for less.
  if (!row?.keys) return 3
  const fit = connectionKeyFit(row.keys, owner, row.accountLabel)
  return fit === 3 ? 5 : 1 + fit
}

async function ranked(
  accounts: readonly IntegrationAccountRow[],
  repoFullName: string,
  deps: Pick<GithubReadCredentialDeps, "connection">
): Promise<{ account: IntegrationAccountRow; rank: number }[]> {
  const owner = ownerOf(repoFullName)
  // A refused credential does not hide its account: see the module comment.
  // An installation that is gone belongs to nobody any more.
  const usable = accounts.filter((account) => account.enabled && account.installation !== "revoked")
  const ranks = await Promise.all(usable.map((account) => rank(account, owner, deps)))
  // Stable: `listAllIntegrationAccounts` is newest-first, and within a rank
  // the most recently configured account stays ahead.
  return usable
    .map((account, index) => ({ account, index, rank: ranks[index] }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
}

const admitted = async (credentialContext: PersonalCredentialContext | undefined) =>
  (
    await admitPersonalCredential(credentialContext, {
      source: "github-user",
      person: LOCAL_PERSON,
    })
  ).ok

/**
 * The integration accounts that may read `repoFullName` on `host`, best first.
 * Exported for the co-located test and for callers that report *which*
 * account a read will use.
 */
export async function githubReadAccountsFor(
  repoFullName: string,
  host: GithubHost = GITHUB_DOT_COM,
  overrides: Partial<GithubReadCredentialDeps> = {},
  credentialContext?: PersonalCredentialContext
): Promise<IntegrationAccountRow[]> {
  const deps = { ...DEFAULT_DEPS, ...overrides }
  const { accounts: connected } = await accountsOnHost(host, deps)
  const accounts = (await ranked(connected, repoFullName, deps)).map(({ account }) => account)
  if (!accounts.some(isPersons) || (await admitted(credentialContext))) return accounts
  return accounts.filter((account) => !isPersons(account))
}

export type GithubReader =
  /** This account reads it, through a `fetch` that signs and guards each request. */
  | {
      kind: "account"
      account: IntegrationAccountRow
      host: GithubHost
      fetch: typeof globalThis.fetch
    }
  /** An account is connected and none can be used; `cause` says why the best one cannot. */
  | { kind: "unusable"; cause?: unknown }
  /** Nobody ever connected an account on this deployment. */
  | { kind: "none" }

/**
 * Who reads `repoFullName` on `host`. Asks GitHub nothing itself, except for
 * an App's installation token when none is at hand.
 */
export async function resolveGithubReader(
  repoFullName: string,
  host: GithubHost = GITHUB_DOT_COM,
  credentialContext?: PersonalCredentialContext,
  options: Partial<GithubReadCredentialDeps> & {
    accept?: (account: IntegrationAccountRow) => boolean
  } = {}
): Promise<GithubReader> {
  const deps = { ...DEFAULT_DEPS, ...options }
  const { accounts: connected, unplaced } = await accountsOnHost(host, deps)
  if (!connected.length) {
    if (!unplaced) return { kind: "none" }
    // Somebody did connect one, maybe here. That is for a person to put right.
    return {
      kind: "unusable",
      ...(isUnverifiedGithubAccount(unplaced)
        ? { cause: new GithubAccountUnverified(unplaced.id) }
        : {}),
    }
  }
  const authority: GithubAuthority = { credentialContext }
  // What every request to the repository can do; each asks for its own later.
  const probe = githubRequestTarget(`${host.apiBaseUrl}/repos/${repoFullName}`, {}, host)
  let cause: unknown
  let personAdmitted: Promise<boolean> | undefined
  for (const { account, rank } of await ranked(connected, repoFullName, deps)) {
    if (options.accept && !options.accept(account)) continue
    if (isPersons(account)) {
      personAdmitted ??= admitted(credentialContext)
      if (!(await personAdmitted)) continue
    }
    try {
      await deps.open(account, probe, authority)
    } catch (error) {
      cause ??= error
      if (needsGithubSignIn(error) && rank !== OTHER_APP) break
      continue
    }
    return {
      kind: "account",
      account,
      host,
      fetch: createGithubOctokitFetch(account, authority, { host, about: repoFullName }),
    }
  }
  return { kind: "unusable", cause }
}

/**
 * Git access for ONE named account: the deployment it belongs to and a token
 * that deployment issued. A Bot run uses this to clone through the account its
 * installation is bound to, never through whichever credential the machine
 * happens to hold. Throws when the account's host or token cannot be resolved:
 * guessing either is how a token reaches the wrong server.
 */
export async function resolveGithubAccountGitAccess(
  account: IntegrationAccountRow,
  repoFullName: string,
  authority: GithubAuthority
): Promise<{ host: GithubHost; token: string }> {
  if (!isGithubProvider(account.providerId))
    throw new Error("The bound account is not a GitHub account")
  if (!account.enabled || account.installation === "revoked")
    throw new Error("The bound GitHub account is disabled or revoked")
  return openGithubCredential(account, githubGitTarget(repoFullName, "read"), authority)
}
