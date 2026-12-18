/**
 * Signing in to the official Cognia account: a person, no organization
 * (ADR-0215 §2).
 *
 * A self-hosted deployment's sign-in ends in an organization: the
 * collaboration server lists the person's memberships and one is adopted
 * (`cloud-sign-in-flow.ts`). The official account is personal. There is no
 * collaboration server to ask and nothing to adopt, so a sign-in is complete
 * once the profile is bound to the person and the person's linked sign-ins
 * are joined to the people the IM adapters already know:
 *
 * 1. PKCE against the official issuer, straight to the provider the person
 *    pressed (`provider=`), the session saved to the keyring;
 * 2. `completeSignIn`: the profile binding (the issuer's `usr_` subject IS
 *    the person's id), the projection, and the desktop host;
 * 3. the ID token's `cognia_identities` linked onto that person, and the
 *    Feishu principals whose union id matches learn the login's subject.
 *
 * Step 3 is best-effort, exactly as it is after adopting an organization: a
 * failure leaves the person signed in and unjoined.
 */

import { isSupersededAuthError, withSignInRecheck } from "./auth-operation"
import { readCloudSessionState } from "./cloud-session"
import {
  completeSignIn,
  type CompleteSignInDeps,
  type CompletedSignIn,
  type HostLinkStatus,
} from "./complete-sign-in"
import { issuerIdentities } from "./issuer-identities"
import {
  linkSignedInIdentities,
  type IdentityConflict,
  type LinkSignedInIdentitiesReport,
} from "./link-signed-in-identities"
import {
  officialLogtoConfig,
  type OfficialConfigOptions,
  type OfficialDeployment,
} from "./official-deployment"
import { assertSignedInIdentityOwner, type SignedInIdentity } from "./sign-in"
import type { UserBindingRegistry } from "./user-binding"

import { attachSignInToPrincipals } from "./principal-links"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { signInToLogto } from "@/lib/logto/app-session"

import type { CollabExternalIdentity } from "@/lib/collab/client"
import type { LogtoDrivers, LogtoSession } from "@/lib/logto/client"

export interface PersonalSignInDeps {
  localAccountId?: string
  registry?: UserBindingRegistry
  assertCurrent?: () => void
  authRevision?: string
  signIn?: typeof signInToLogto
  complete?: (
    session: LogtoSession,
    deps: CompleteSignInDeps
  ) => Promise<SignedInIdentity | CompletedSignIn>
  linkIdentities?: (input: {
    userId: string
    identities: readonly CollabExternalIdentity[]
    assertCurrent?: () => void
  }) => Promise<LinkSignedInIdentitiesReport>
  attachPrincipals?: typeof attachSignInToPrincipals
  /** Reads the profile back after a failure past the commit. */
  readState?: typeof readCloudSessionState
  now?: () => number
}

/**
 * What the sign-in could and could not connect, in the four words the screens
 * use: connected, needs approval, conflict (another person's; never merged),
 * unavailable (could not be checked; the sign-in stands). Counts only: no
 * subject or principal id leaves this module.
 */
export interface SignInLinkSummary {
  /** The sign-ins (Feishu, GitHub…) the issuer linked to the person. */
  identities: { connected: number; conflicts: number; unavailable: boolean }
  /** IM principals (bot users) that matched those sign-ins. */
  principals: {
    connected: number
    awaitingApproval: number
    conflicts: number
    unavailable: boolean
  }
  /** The desktop host's record of who is signed in. */
  host: HostLinkStatus
}

export interface PersonalSignIn {
  session: LogtoSession
  identity: SignedInIdentity
  /**
   * Linked sign-ins that already belong to ANOTHER local user. Nothing was
   * merged: two Users for one human is a migration a person confirms.
   */
  identityConflicts: IdentityConflict[]
  links: SignInLinkSummary
}

/** Whether a sign-in left anything the person should hear about. */
export function linksNeedAttention(links: SignInLinkSummary): boolean {
  return (
    links.identities.conflicts > 0 ||
    links.identities.unavailable ||
    links.principals.conflicts > 0 ||
    links.principals.awaitingApproval > 0 ||
    links.principals.unavailable ||
    links.host === "unavailable"
  )
}

/** Bind the profile to the person a fresh official session names, and join their sign-ins. */
export async function settlePersonalSignIn(
  session: LogtoSession,
  deps: PersonalSignInDeps = {}
): Promise<PersonalSignIn> {
  const localAccountId = deps.localAccountId ?? getActiveAccountId()
  const now = deps.now ?? Date.now
  deps.assertCurrent?.()
  const identity = await (deps.complete ?? completeSignIn)(session, {
    localAccountId,
    ...(deps.assertCurrent ? { assertCurrent: deps.assertCurrent } : {}),
    ...(deps.authRevision ? { authRevision: deps.authRevision } : {}),
  })
  deps.assertCurrent?.()

  const links: SignInLinkSummary = {
    identities: { connected: 0, conflicts: 0, unavailable: false },
    principals: { connected: 0, awaitingApproval: 0, conflicts: 0, unavailable: false },
    host: "hostLink" in identity ? identity.hostLink : "not-applicable",
  }
  let identityConflicts: IdentityConflict[] = []
  const identities = issuerIdentities(session)
  if (identities.length > 0) {
    try {
      const report = await (deps.linkIdentities ?? linkSignedInIdentities)({
        userId: identity.user.id,
        identities,
        ...(deps.assertCurrent ? { assertCurrent: deps.assertCurrent } : {}),
      })
      deps.assertCurrent?.()
      identityConflicts = report.conflicts
      links.identities.connected = report.linked.length
      links.identities.conflicts = report.conflicts.length
      if (identityConflicts.length > 0) {
        console.warn("[identity] linked sign-ins already belong to another user", identityConflicts)
      }
      const logtoSubject = identity.binding.logtoSubject
      if (logtoSubject && report.linked.length > 0) {
        try {
          const attached = await (deps.attachPrincipals ?? attachSignInToPrincipals)({
            userId: identity.user.id,
            logtoSubject,
            identities: report.linked,
            now: now(),
            ...(deps.assertCurrent ? { assertCurrent: deps.assertCurrent } : {}),
          })
          links.principals.connected = attached.attached.length
          links.principals.awaitingApproval = attached.awaitingApproval.length
          links.principals.conflicts = attached.foreign.length
          links.principals.unavailable = attached.unavailable > 0
          if (attached.foreign.length > 0) {
            console.warn(
              "[identity] Feishu principals matching the sign-in belong to another user",
              attached.foreign
            )
          }
        } catch (error) {
          if (isSupersededAuthError(error)) throw error
          console.warn("[identity] could not join the sign-in to its IM principals", error)
          links.principals.unavailable = true
        }
      }
    } catch (error) {
      if (isSupersededAuthError(error)) throw error
      console.warn("[identity] could not link the official account's sign-ins", error)
      links.identities.unavailable = true
    }
  }
  deps.assertCurrent?.()
  return { session, identity, identityConflicts, links }
}

/** Sign in to the official account and settle the person. */
export async function signInToOfficialAccount(
  deployment: OfficialDeployment,
  drivers: LogtoDrivers,
  options: OfficialConfigOptions,
  deps: PersonalSignInDeps = {}
): Promise<PersonalSignIn> {
  const localAccountId = deps.localAccountId ?? getActiveAccountId()
  let committed: PersonalSignIn | undefined
  const complete = (candidate: LogtoSession, scoped: CompleteSignInDeps) =>
    (deps.complete ?? completeSignIn)(candidate, {
      ...scoped,
      ...(deps.registry ? { registry: deps.registry } : {}),
    })
  // A failure after the credentials were committed is reported as what the
  // profile now IS (`SignInIncompleteError`), never as a bare error a re-read
  // would contradict.
  return withSignInRecheck(
    async (markCommitted) => {
      const session = await (deps.signIn ?? signInToLogto)(
        officialLogtoConfig(deployment, options),
        drivers,
        {
          localAccountId,
          beforeCommit: async (candidate) => {
            deps.assertCurrent?.()
            await assertSignedInIdentityOwner(candidate, {
              localAccountId,
              registry: deps.registry,
            })
            deps.assertCurrent?.()
          },
          afterCommit: async (candidate, context) => {
            markCommitted()
            const assertCurrent = () => {
              deps.assertCurrent?.()
              context.assertCurrent()
            }
            assertCurrent()
            committed = await settlePersonalSignIn(candidate, {
              ...deps,
              localAccountId,
              complete,
              assertCurrent,
              ...(context.authRevision ? { authRevision: context.authRevision } : {}),
            })
          },
        }
      )
      if (committed) return committed
      // Injected sign-in drivers may return a session without committing.
      markCommitted()
      return settlePersonalSignIn(session, { ...deps, localAccountId, complete })
    },
    () =>
      (deps.readState ?? readCloudSessionState)({
        localAccountId,
        ...(deps.registry ? { registry: deps.registry } : {}),
      })
  )
}
