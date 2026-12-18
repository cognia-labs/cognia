/**
 * The unified cloud sign-in, end to end, with no UI in it.
 *
 * # The shape of a sign-in
 *
 * 1. Discovery says which Logto to talk to and which methods it offers
 *    (`lib/identity/deployment-discovery.ts`).
 * 2. The person authenticates: a social button (`direct_sign_in`), the plain
 *    Logto page, or a manual configuration under Advanced. The token that
 *    comes back names a subject and no organization yet.
 * 3. `GET /v1/account/memberships` on the collaboration server answers with
 *    every organization the subject holds standing in. None means the person
 *    either claims the deployment (bootstrap credential) or redeems an
 *    invitation. One is adopted. Several are offered.
 * 4. Adopting an organization mints an organization token (a refresh with
 *    `organization_id`), binds the profile to the SERVER's ids, points the
 *    collaboration connection at the service, and pulls the plane.
 *
 * # Why the server's ids win
 *
 * The first sign-in derives a user id and an org id from the Logto claims so
 * every machine agrees without asking anyone. The server, once reached,
 * assigns its own and keys every route on them. Step 4 therefore rebinds to
 * the ids the server answered with, rekeying whatever the derived ids had
 * already been written on (`reconcileUserId`), and keeps the derived user id
 * as a legacy alias.
 */

import { withSignInRecheck } from "./auth-operation"
import { readCloudSessionState } from "./cloud-session"
import { completeSignIn, type CompleteSignInDeps } from "./complete-sign-in"
import { readLogtoIdentity } from "./logto-claims"
import {
  clearPendingInvitation,
  readPendingInvitation,
  redemptionOperationFor,
  rememberPendingInvitation,
  type PendingInvitationStore,
} from "./pending-invitation"
import { reconcileUserId } from "./reconcile-user-id"
import {
  linkSignedInIdentities,
  type IdentityConflict,
  type LinkSignedInIdentitiesReport,
} from "./link-signed-in-identities"
import { attachSignInToPrincipals } from "./principal-links"
import { UserBindingRegistry } from "./user-binding"
import { assertSignedInIdentityOwner } from "./sign-in"

import {
  CollabClient,
  CollabError,
  type CollabAccountMembership,
  type CollabExternalIdentity,
} from "@/lib/collab/client"
import { saveCollabConnection } from "@/lib/collab/connection"
import { requestFreshCollabRefresh } from "@/lib/collab/refresh-scheduler"
import { getActiveAccountId, getOpenAccountDatabaseId } from "@/lib/accounts/active-account-id"
import {
  ORGANIZATIONS_SCOPE,
  refreshLogtoToken,
  type LogtoClientConfig,
  type LogtoDrivers,
  type LogtoSession,
} from "@/lib/logto/client"
import type { saveLogtoSession, loadLogtoSession } from "@/lib/logto/session-store"
import {
  signInToLogto,
  updateLogtoSession,
  type LogtoAuthCommitContext,
} from "@/lib/logto/app-session"
import { createPlatformFetch } from "@/lib/network/platform-fetch"
import { authConfigIssuerKind } from "@/lib/tauri/companion-auth"

import type { ReadyDeployment } from "./deployment-discovery"

export { ORGANIZATIONS_SCOPE }

export type CloudSignInMethod =
  | { kind: "social"; directSignIn: string }
  | { kind: "logto" }
  | { kind: "manual"; config: LogtoClientConfig }

export type CloudSignInErrorCode =
  | "no-collaboration-service"
  | "reauth-required"
  | "not-invited"
  | "invalid-invitation"
  | "inactive-profile"
  | "cancelled"

export class CloudSignInError extends Error {
  constructor(
    readonly code: CloudSignInErrorCode,
    message: string
  ) {
    super(message)
    this.name = "CloudSignInError"
  }
}

export interface CloudSignInDeps {
  localAccountId?: string
  openAccountId?: () => string | null
  signIn?: typeof signInToLogto
  complete?: (session: LogtoSession, deps: CompleteSignInDeps) => Promise<unknown>
  validate?: typeof assertSignedInIdentityOwner
  assertCurrent?: () => void
  refresh?: typeof refreshLogtoToken
  save?: typeof saveLogtoSession
  load?: typeof loadLogtoSession
  fetchImpl?: typeof fetch
  registry?: Pick<UserBindingRegistry, "get" | "setOrgId" | "reconcileUserId">
  makeClient?: (
    baseUrl: string,
    accessToken: string
  ) => Pick<CollabClient, "accountMemberships" | "bootstrapAccount" | "acceptInvitationByToken">
  saveConnection?: typeof saveCollabConnection
  reconcile?: typeof reconcileUserId
  linkIdentities?: (input: {
    userId: string
    identities: readonly CollabExternalIdentity[]
    assertCurrent?: () => void
  }) => Promise<LinkSignedInIdentitiesReport>
  /** Writes the login's subject onto the Feishu principals the person holds. */
  attachPrincipals?: typeof attachSignInToPrincipals
  refreshPlane?: (localAccountId: string) => Promise<unknown>
  operationId?: () => string
  /** Where the invitation under redemption is kept; sessionStorage by default. */
  pendingInvitations?: PendingInvitationStore
  /** Reads the profile back after a sign-in failed past its commit. */
  readState?: typeof readCloudSessionState
  now?: () => number
}

function fetchFor(deps: CloudSignInDeps): typeof fetch {
  return deps.fetchImpl ?? (createPlatformFetch() as unknown as typeof fetch)
}

function clientFor(deps: CloudSignInDeps, baseUrl: string, accessToken: string) {
  if (deps.makeClient) return deps.makeClient(baseUrl, accessToken)
  return new CollabClient({
    baseUrl,
    accessToken: async () => accessToken,
    fetchImpl: fetchFor(deps),
  })
}

function newOperationId(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return `op_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`
}

export interface LogtoConfigOptions {
  redirectUri: string
  /** Web popups use the web application, desktop and CLI the native one. */
  clientKind: "web" | "native"
  directSignIn?: string
  organizationId?: string
}

/** The client configuration discovery implies, for one method. */
export function logtoConfigFor(
  deployment: ReadyDeployment,
  options: LogtoConfigOptions
): LogtoClientConfig {
  const oidc = deployment.config.oidc
  if (!oidc) throw new Error("the deployment announces no OIDC configuration")
  const clientId =
    options.clientKind === "native" && oidc.nativeClientId ? oidc.nativeClientId : oidc.webClientId
  const issuerKind = authConfigIssuerKind(deployment.config)
  // Organizations are a Logto concept; a generic issuer would refuse the scope.
  const scopes = Array.from(
    new Set([...(oidc.scopes ?? []), ...(issuerKind === "logto" ? [ORGANIZATIONS_SCOPE] : [])])
  )
  return {
    issuer: oidc.issuer,
    clientId,
    redirectUri: options.redirectUri,
    resource: oidc.audience,
    scopes,
    issuerKind,
    ...(options.directSignIn ? { directSignIn: options.directSignIn } : {}),
    ...(options.organizationId ? { organizationId: options.organizationId } : {}),
  }
}

/**
 * Authenticate and bind the profile to the person. No organization yet: the
 * binding carries the derived user id until an organization is adopted.
 */
export async function signInWithDeployment(
  deployment: ReadyDeployment,
  method: CloudSignInMethod,
  drivers: LogtoDrivers,
  options: Omit<LogtoConfigOptions, "directSignIn" | "organizationId">,
  deps: CloudSignInDeps = {}
): Promise<LogtoSession> {
  const localAccountId = deps.localAccountId ?? getActiveAccountId()
  const config =
    method.kind === "manual"
      ? method.config
      : logtoConfigFor(deployment, {
          ...options,
          ...(method.kind === "social" ? { directSignIn: method.directSignIn } : {}),
        })
  let bound = false
  const bind = async (candidate: LogtoSession, context?: LogtoAuthCommitContext) => {
    const assertCurrent = context
      ? () => {
          deps.assertCurrent?.()
          context.assertCurrent()
        }
      : deps.assertCurrent
    assertCurrent?.()
    await (deps.complete ?? completeSignIn)(candidate, {
      localAccountId,
      ...(assertCurrent ? { assertCurrent } : {}),
      ...(context?.authRevision ? { authRevision: context.authRevision } : {}),
    })
    assertCurrent?.()
    bound = true
  }
  // A failure after the credentials were committed is reported as what the
  // profile now IS (`SignInIncompleteError`), never as a bare error.
  return withSignInRecheck(
    async (markCommitted) => {
      const session = await (deps.signIn ?? signInToLogto)(config, drivers, {
        localAccountId,
        beforeCommit: async (candidate) => {
          deps.assertCurrent?.()
          await (deps.validate ?? assertSignedInIdentityOwner)(candidate, { localAccountId })
          deps.assertCurrent?.()
        },
        afterCommit: async (candidate, context) => {
          markCommitted()
          await bind(candidate, context)
        },
      })
      // Injected sign-in drivers may return a session directly; production
      // commits through bind above.
      if (!bound) {
        markCommitted()
        await bind(session)
      }
      return session
    },
    () =>
      (deps.readState ?? readCloudSessionState)({
        localAccountId,
        ...(deps.registry ? { registry: deps.registry } : {}),
      })
  )
}

export type AccountStanding =
  | { kind: "none"; identities: CollabExternalIdentity[] }
  | { kind: "one"; membership: CollabAccountMembership; identities: CollabExternalIdentity[] }
  | { kind: "many"; memberships: CollabAccountMembership[]; identities: CollabExternalIdentity[] }

/** What the collaboration server says this subject holds. */
export async function resolveStanding(
  deployment: ReadyDeployment,
  session: LogtoSession,
  deps: CloudSignInDeps = {}
): Promise<AccountStanding> {
  if (!deployment.collaborationServiceUrl) {
    throw new CloudSignInError(
      "no-collaboration-service",
      "the deployment announces no collaboration service, so there is nothing to join"
    )
  }
  const client = clientFor(deps, deployment.collaborationServiceUrl, session.accessToken)
  const { memberships, identities = [] } = await client.accountMemberships()
  if (memberships.length === 0) return { kind: "none", identities }
  if (memberships.length === 1) return { kind: "one", membership: memberships[0]!, identities }
  return { kind: "many", memberships, identities }
}

export interface OrganizationTarget {
  /** The server's org id, the one every route is keyed on. */
  orgId: string
  logtoOrganizationId: string
  /** The server's user id for this person in that org. */
  userId: string
  /**
   * The social identities the server reported for the subject. Linked onto
   * `userId` after adoption, so the GitHub or Feishu login and the IM
   * principal the adapters filed resolve to one person.
   */
  identities?: readonly CollabExternalIdentity[]
}

export interface AdoptedOrganization {
  session: LogtoSession
  orgId: string
  userId: string
  /** True when the binding carried a derived id that was moved aside. */
  reconciled: boolean
  /**
   * Social subjects that already belong to ANOTHER local user. Nothing was
   * merged: two Users for one human is a migration a person confirms.
   */
  identityConflicts: IdentityConflict[]
}

/**
 * Make one organization the profile's: an organization token, the binding on
 * the server's ids, the collaboration connection, and a first pull.
 */
export async function adoptOrganization(
  deployment: ReadyDeployment,
  session: LogtoSession,
  target: OrganizationTarget,
  deps: CloudSignInDeps = {}
): Promise<AdoptedOrganization> {
  const localAccountId = deps.localAccountId ?? getActiveAccountId()
  const openAccountId = (deps.openAccountId ?? getOpenAccountDatabaseId)()
  if (openAccountId !== null && openAccountId !== localAccountId) {
    throw new CloudSignInError(
      "inactive-profile",
      "switch to this local profile before adopting or changing its organization"
    )
  }
  if (!deployment.collaborationServiceUrl) {
    throw new CloudSignInError(
      "no-collaboration-service",
      "the deployment announces no collaboration service"
    )
  }
  if (!session.refreshToken) {
    throw new CloudSignInError(
      "reauth-required",
      "the session has no refresh token, so an organization token cannot be minted"
    )
  }
  const now = deps.now ?? Date.now
  const registry = deps.registry ?? new UserBindingRegistry()
  let reconciled = false
  let logtoSubject: string | undefined
  let identityConflicts: IdentityConflict[] = []
  // An organization token: the same session, narrowed. Logto answers the
  // refresh grant with `organization_id` only when the authorize request
  // carried the organizations scope, which `logtoConfigFor` always adds.
  const merged = await updateLogtoSession(
    session,
    async () => {
      const orgSession = await (deps.refresh ?? refreshLogtoToken)(
        {
          issuer: session.issuer,
          clientId: session.clientId,
          resource: session.resource,
          redirectUri: "",
          organizationId: target.logtoOrganizationId,
          scopes: session.scopes,
        },
        session.refreshToken!,
        fetchFor(deps)
      )
      return {
        ...orgSession,
        organizationId: target.logtoOrganizationId,
        refreshToken: orgSession.refreshToken ?? session.refreshToken,
        idToken: orgSession.idToken ?? session.idToken,
      }
    },
    {
      localAccountId,
      ...(deps.load ? { load: deps.load } : {}),
      ...(deps.save ? { save: deps.save } : {}),
      beforeCommit: async (candidate) => {
        deps.assertCurrent?.()
        await (deps.validate ?? assertSignedInIdentityOwner)(candidate, {
          localAccountId,
          ...(deps.registry instanceof UserBindingRegistry ? { registry: deps.registry } : {}),
        })
        deps.assertCurrent?.()
      },
      afterCommit: async (candidate, context) => {
        const assertCurrent = () => {
          deps.assertCurrent?.()
          context.assertCurrent()
        }
        const authScope = {
          assertCurrent,
          ...(context.authRevision ? { authRevision: context.authRevision } : {}),
        }
        assertCurrent()
        await (deps.complete ?? completeSignIn)(candidate, {
          localAccountId,
          ...authScope,
          deferScopeNotification: true,
        })
        assertCurrent()
        const binding = await registry.get(localAccountId)
        assertCurrent()
        logtoSubject = binding?.logtoSubject
        if (binding && binding.userId !== target.userId) {
          await (deps.reconcile ?? reconcileUserId)(
            {
              localAccountId,
              legacyUserId: binding.userId,
              canonicalUserId: target.userId,
              accessToken: candidate.accessToken,
              orgId: target.orgId,
              now: now(),
            },
            { registry, ...authScope }
          )
          assertCurrent()
          reconciled = true
        }
        await registry.setOrgId(localAccountId, target.orgId, now(), assertCurrent)
        assertCurrent()
        // The join of this login to the people the IM adapters already know.
        // Best-effort: a failure here leaves the person adopted and unjoined.
        if (target.identities && target.identities.length > 0) {
          try {
            const report = await (deps.linkIdentities ?? linkSignedInIdentities)({
              userId: target.userId,
              identities: target.identities,
              assertCurrent,
            })
            assertCurrent()
            identityConflicts = report.conflicts
            if (identityConflicts.length > 0) {
              console.warn(
                "[identity] social identities already belong to another user",
                identityConflicts
              )
            }
            // The Feishu bots this person already talks to learn who they are: each
            // principal of theirs whose union_id matches a linked Feishu identity
            // records the login's subject.
            if (logtoSubject && report.linked.length > 0) {
              const attached = await (deps.attachPrincipals ?? attachSignInToPrincipals)({
                userId: target.userId,
                logtoSubject,
                identities: report.linked,
                now: now(),
                assertCurrent,
              })
              if (attached.foreign.length > 0) {
                console.warn(
                  "[identity] Feishu principals matching the sign-in belong to another user",
                  attached.foreign
                )
              }
            }
          } catch (error) {
            console.warn("[identity] could not link the sign-in's social identities", error)
          }
        }
        assertCurrent()
        // Publish the settled binding and its endpoint together.
        ;(deps.saveConnection ?? saveCollabConnection)(localAccountId, {
          baseUrl: deployment.collaborationServiceUrl!,
          ...(deployment.webOrigin ? { webOrigin: deployment.webOrigin } : {}),
        })
      },
    }
  )

  // Other workspaces and activity can converge in the background. A read
  // started under the previous organization cannot satisfy this refresh.
  void (deps.refreshPlane ?? requestFreshCollabRefresh)(localAccountId).catch((error) => {
    console.warn("[identity] could not refresh the organization mirror", error)
  })
  return {
    session: merged,
    orgId: target.orgId,
    userId: target.userId,
    reconciled,
    identityConflicts,
  }
}

export interface ClaimDeploymentInput {
  credential: string
  orgName: string
  displayName?: string
  email?: string
}

/** First owner: present the one-time credential, then adopt the new org. */
export async function claimDeployment(
  deployment: ReadyDeployment,
  session: LogtoSession,
  input: ClaimDeploymentInput,
  deps: CloudSignInDeps = {}
): Promise<AdoptedOrganization> {
  if (!deployment.collaborationServiceUrl) {
    throw new CloudSignInError(
      "no-collaboration-service",
      "the deployment announces no collaboration service"
    )
  }
  const client = clientFor(deps, deployment.collaborationServiceUrl, session.accessToken)
  const created = await client.bootstrapAccount({
    operationId: (deps.operationId ?? newOperationId)(),
    credential: input.credential.trim(),
    orgName: input.orgName.trim(),
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.email ? { email: input.email } : {}),
  })
  deps.assertCurrent?.()
  return adoptOrganization(
    deployment,
    session,
    {
      orgId: created.orgId,
      logtoOrganizationId: created.logtoOrganizationId,
      userId: created.userId,
    },
    deps
  )
}

/**
 * Whether the server refused the invitation for good (spent, revoked, expired,
 * not this person's, the organization suspended): a retry cannot succeed, so
 * the kept token goes. A network failure, a 5xx (the identity-provider leg
 * answers 502 and asks for a retry with the same operation), a 401 or a rate
 * limit leaves it, and the next attempt resumes the same operation.
 */
export function isFinalInvitationRefusal(cause: unknown): boolean {
  if (!(cause instanceof CollabError)) return false
  if (cause.status === 401 || cause.status === 408 || cause.status === 429) return false
  return cause.status >= 400 && cause.status < 500
}

/**
 * Redeem an invitation token, then adopt the org it named.
 *
 * The attempt is recorded with the token before the request goes out, under
 * an operation id fixed per account, and cleared only once the organization
 * has been adopted or the server refused the invitation for good. A response
 * lost after the server committed, or an adoption that failed, is resumed by
 * the next attempt rather than read as a second redemption.
 */
export async function redeemInvitation(
  deployment: ReadyDeployment,
  session: LogtoSession,
  token: string,
  deps: CloudSignInDeps & { displayName?: string } = {}
): Promise<AdoptedOrganization> {
  if (!deployment.collaborationServiceUrl) {
    throw new CloudSignInError(
      "no-collaboration-service",
      "the deployment announces no collaboration service"
    )
  }
  const trimmed = token.trim()
  const kept = deps.pendingInvitations
  rememberPendingInvitation(trimmed, kept)
  const subject = readLogtoIdentity(session)?.access.subject ?? null
  const operationId = redemptionOperationFor(
    trimmed,
    subject,
    deps.operationId ?? newOperationId,
    kept
  )
  const client = clientFor(deps, deployment.collaborationServiceUrl, session.accessToken)
  let accepted: Awaited<ReturnType<typeof client.acceptInvitationByToken>>
  try {
    accepted = await client.acceptInvitationByToken({
      operationId,
      token: trimmed,
      ...(deps.displayName ? { displayName: deps.displayName } : {}),
    })
  } catch (cause) {
    if (isFinalInvitationRefusal(cause)) clearPendingInvitation(kept)
    throw cause
  }
  deps.assertCurrent?.()
  const adopted = await adoptOrganization(
    deployment,
    session,
    {
      orgId: accepted.orgId,
      logtoOrganizationId: accepted.logtoOrganizationId,
      userId: accepted.userId,
    },
    deps
  )
  clearPendingInvitation(kept)
  return adopted
}

/**
 * Standing plus the invitation that arrived before sign-in, as one decision:
 * a pending token is redeemed before the memberships are even looked at,
 * because that is what the person came here to do.
 */
export async function settleAfterSignIn(
  deployment: ReadyDeployment,
  session: LogtoSession,
  deps: CloudSignInDeps = {}
): Promise<
  | { outcome: "adopted"; adopted: AdoptedOrganization }
  | {
      outcome: "choose"
      memberships: CollabAccountMembership[]
      identities: CollabExternalIdentity[]
    }
  | { outcome: "unaffiliated" }
> {
  const pending = readPendingInvitation(deps.pendingInvitations)
  if (pending) {
    return {
      outcome: "adopted",
      adopted: await redeemInvitation(deployment, session, pending.token, deps),
    }
  }
  const standing = await resolveStanding(deployment, session, deps)
  deps.assertCurrent?.()
  switch (standing.kind) {
    case "none":
      return { outcome: "unaffiliated" }
    case "one":
      return {
        outcome: "adopted",
        adopted: await adoptOrganization(
          deployment,
          session,
          {
            orgId: standing.membership.orgId,
            logtoOrganizationId: standing.membership.logtoOrganizationId ?? "",
            userId: standing.membership.userId,
            identities: standing.identities,
          },
          deps
        ),
      }
    case "many":
      return {
        outcome: "choose",
        memberships: standing.memberships,
        identities: standing.identities,
      }
  }
}
