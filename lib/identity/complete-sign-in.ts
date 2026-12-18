/**
 * The whole of signing in, in one call — ADR-0149.
 *
 * Three things have to happen together and none of them is the UI's business:
 * the profile binds to a person (registry), the person is mirrored into the
 * queryable projection (Dexie), and the host is told (SecurityStore). Splitting
 * that across a settings card is how one of them ends up forgotten on the
 * sign-out path.
 *
 * # Failure shape
 *
 * The binding is the only step that may refuse: a profile that belongs to
 * somebody else raises `UserBindingError`, and nothing after it runs. The host
 * mirror is best-effort in the other direction — a desktop whose companion
 * server has never started has no SecurityStore, which is normal, so a failure
 * there is logged and does not undo a sign-in the user just completed.
 */

import { getActiveAccountId, notifyAccountScopeChanged } from "@/lib/accounts/active-account-id"

import { isSupersededAuthError } from "./auth-operation"
import { identityProjection } from "./identity-projection"
import { bindHostPerson, unbindHostPerson, type HostPersonDeps } from "./host-person"
import {
  bindSignedInIdentity,
  type IdentityProjectionWriter,
  type SignedInIdentity,
} from "./sign-in"
import { UserBindingRegistry } from "./user-binding"
import { unlinkSelfBoundPrincipals } from "./principal-links"

import type { LogtoSession } from "@/lib/logto/client"
import type { UserBindingRow } from "@/lib/accounts/account-db"

export interface CompleteSignInDeps {
  /** A compound organization switch publishes after saving the connection. */
  deferScopeNotification?: boolean
  assertCurrent?: () => void
  authRevision?: string
  /** Defaults to the profile this runtime is serving. */
  localAccountId?: string
  registry?: UserBindingRegistry
  projection?: IdentityProjectionWriter
  host?: HostPersonDeps
  takeOverProfile?: boolean
  now?: () => number
  onHostMirrorFailed?: (error: unknown) => void
  /** Unlinks the Feishu principals a self-bind admitted for the departing person. */
  unlinkSelfBound?: typeof unlinkSelfBoundPrincipals
}

function reportHostFailure(deps: CompleteSignInDeps, error: unknown): void {
  if (deps.onHostMirrorFailed) {
    deps.onHostMirrorFailed(error)
    return
  }
  console.warn("[identity] could not mirror the signed-in person to the host", error)
}

/**
 * Whether the desktop host now knows who is signed in. `unavailable` is the
 * best-effort mirror failing (a companion server that never started, a locked
 * host): the sign-in stands, and the identity tab offers to retry it for the
 * same person.
 */
export type HostLinkStatus = "connected" | "unavailable" | "not-applicable"

export interface CompletedSignIn extends SignedInIdentity {
  hostLink: HostLinkStatus
}

/** What a sign-out's local cleanup did, step by step, once the binding is deactivated. */
export interface SignOutCleanup {
  /** Self-bound IM principals of the departing person. */
  botLinks: "done" | "failed" | "not-applicable"
  /** The desktop host's record of the person. */
  hostLink: "done" | "failed" | "not-applicable"
}

/** Bind the profile, fill the projection, and tell the host. */
export async function completeSignIn(
  session: LogtoSession,
  deps: CompleteSignInDeps = {}
): Promise<CompletedSignIn> {
  const localAccountId = deps.localAccountId ?? getActiveAccountId()
  deps.assertCurrent?.()

  const identity = await bindSignedInIdentity(session, {
    localAccountId,
    registry: deps.registry,
    projection: deps.projection ?? identityProjection,
    ...(deps.assertCurrent ? { assertCurrent: deps.assertCurrent } : {}),
    ...(deps.takeOverProfile ? { takeOverProfile: true } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.unlinkSelfBound ? { unlinkSelfBound: deps.unlinkSelfBound } : {}),
  })
  deps.assertCurrent?.()

  let hostLink: HostLinkStatus
  try {
    const mirrored = await bindHostPerson(
      {
        localAccountId,
        userId: identity.user.id,
        // The token travels; the issuer/audience it is validated against do
        // NOT. The host reads those from its own configuration, because a
        // caller that picks its own trust anchor is not being verified at all.
        accessToken: session.accessToken,
        ...(identity.org ? { orgId: identity.org.id } : {}),
      },
      { ...deps.host, ...(deps.authRevision ? { authRevision: deps.authRevision } : {}) }
    )
    hostLink = mirrored ? "connected" : "not-applicable"
  } catch (error) {
    reportHostFailure(deps, error)
    hostLink = "unavailable"
  }
  deps.assertCurrent?.()
  if (!deps.deferScopeNotification) notifyAccountScopeChanged()

  return { ...identity, hostLink }
}

/**
 * Sign out: deactivate the binding and tell the host to forget the person.
 * Keep its owner so another Person cannot adopt the retained local data.
 *
 * Deliberately leaves the projection alone. Those rows are a cache of who
 * people ARE, not of who is signed in — clearing them would blank every name on
 * an issue the moment somebody signed out, and they are re-filled from the
 * server anyway.
 */
export async function completeSignOut(deps: CompleteSignInDeps = {}): Promise<SignOutCleanup> {
  const localAccountId = deps.localAccountId ?? getActiveAccountId()
  const registry = deps.registry ?? new UserBindingRegistry()
  deps.assertCurrent?.()

  const departing = await registry.get(localAccountId)
  deps.assertCurrent?.()
  // The one step that may refuse: a binding left active after the credentials
  // are gone is what `identity-reconcile.ts` finishes on the next start.
  await registry.signOut(localAccountId, undefined, deps.assertCurrent)
  deps.assertCurrent?.()

  // Bots this person reached only because they were signed in here stop
  // answering them. Best-effort: the sign-out itself has already happened.
  let botLinks: SignOutCleanup["botLinks"] = "not-applicable"
  if (departing) {
    try {
      await (deps.unlinkSelfBound ?? unlinkSelfBoundPrincipals)({
        localAccountId,
        userId: departing.userId,
        ...(deps.assertCurrent ? { assertCurrent: deps.assertCurrent } : {}),
      })
      botLinks = "done"
    } catch (error) {
      if (isSupersededAuthError(error)) throw error
      console.warn("[identity] could not unlink self-bound Feishu principals", error)
      botLinks = "failed"
    }
  }
  deps.assertCurrent?.()

  let hostLink: SignOutCleanup["hostLink"]
  try {
    const unbound = await unbindHostPerson(localAccountId, {
      ...deps.host,
      ...(deps.authRevision ? { authRevision: deps.authRevision } : {}),
    })
    hostLink = unbound ? "done" : "not-applicable"
  } catch (error) {
    reportHostFailure(deps, error)
    hostLink = "failed"
  }
  deps.assertCurrent?.()
  notifyAccountScopeChanged()
  return { botLinks, hostLink }
}

/** Who is signed into this profile, or `null`. */
export async function readSignedInPerson(
  deps: CompleteSignInDeps = {}
): Promise<UserBindingRow | null> {
  const localAccountId = deps.localAccountId ?? getActiveAccountId()
  const registry = deps.registry ?? new UserBindingRegistry()
  return registry.get(localAccountId)
}
