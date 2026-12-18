/**
 * Finishing what an interrupted sign-in or sign-out left half done, for the
 * profile this runtime serves.
 *
 * Two stores hold a profile's cloud identity: the credential store (keyring)
 * and the binding registry (Dexie). No transaction spans both, so a crash or a
 * refused write between them leaves one ahead of the other:
 *
 * - **Sign-out interrupted after the clear.** The credentials are gone, the
 *   binding is still active. The profile reads `signed-out`, yet the host and
 *   the IM bots still treat the person as signed in here. The fix is the
 *   deactivation the sign-out would have done, but only once the absence of
 *   credentials is PROVEN under the auth lock: a keyring that cannot be read,
 *   a newer sign-in, or a binding that changed since it was observed are not
 *   "absent", and leave everything alone.
 * - **Sign-in whose profile cache did not land.** The credentials and the
 *   binding are committed (the profile reads `active`) but the projection rows
 *   are missing. They are written again, for the same person, only while that
 *   profile is the open one.
 *
 * Runs at start and when the app returns to the foreground or the network
 * (`hooks/account/use-cloud-identity-reconcile.ts`). Concurrent triggers for
 * one profile share a single run, so a burst of events reads the state once.
 */

import {
  captureAccountScope,
  getActiveAccountId,
  notifyAccountScopeChanged,
} from "@/lib/accounts/active-account-id"
import { getDb } from "@/lib/db/schema"
import { withClearedLogtoCredentials } from "@/lib/logto/app-session"
import { externalIdentityId } from "@/types/identity"

import { readCloudSessionState, type CloudSessionState } from "./cloud-session"
import { completeSignOut, type CompleteSignInDeps, type SignOutCleanup } from "./complete-sign-in"
import { writeIdentityProjection } from "./identity-projection"
import { readLogtoIdentity } from "./logto-claims"
import { resolveIdentityFromClaims, signedInIdentityFor, type SignedInIdentity } from "./sign-in"
import { UserBindingRegistry } from "./user-binding"

import type { UserBindingRow } from "@/lib/accounts/account-db"

/**
 * - `nothing-to-do`: both stores agree.
 * - `binding-deactivated`: an interrupted sign-out was finished.
 * - `profile-repaired`: the cached profile of the signed-in person was written.
 * - `skipped`: the state could not be read, the profile is not the open one, or
 *   something changed while checking. Nothing was written; a later run retries.
 */
export type IdentityReconcileOutcome =
  "nothing-to-do" | "binding-deactivated" | "profile-repaired" | "skipped"

export interface IdentityReconcileDeps {
  readState?: (localAccountId: string) => Promise<CloudSessionState>
  registry?: UserBindingRegistry
  withCleared?: typeof withClearedLogtoCredentials
  complete?: (deps: CompleteSignInDeps) => Promise<SignOutCleanup>
  /** Whether the projection rows of `identity` are missing from the open profile. */
  projectionMissing?: (identity: SignedInIdentity) => Promise<boolean>
  writeProjection?: (identity: SignedInIdentity, assertCurrent: () => void) => Promise<void>
  captureScope?: (localAccountId: string) => () => void
}

function sameBinding(left: UserBindingRow | null, right: UserBindingRow): boolean {
  return (
    !!left &&
    left.signedOutAt === undefined &&
    left.userId === right.userId &&
    left.logtoSubject === right.logtoSubject &&
    left.logtoIssuer === right.logtoIssuer &&
    left.updatedAt === right.updatedAt
  )
}

async function finishInterruptedSignOut(
  localAccountId: string,
  deps: IdentityReconcileDeps
): Promise<IdentityReconcileOutcome> {
  const registry = deps.registry ?? new UserBindingRegistry()
  const observed = await registry.get(localAccountId)
  if (!observed) return "nothing-to-do"
  const finished = await (deps.withCleared ?? withClearedLogtoCredentials)(
    async (context) => {
      // Compare again under the lock: a sign-in that committed in between
      // re-bound the profile, and that binding is not ours to deactivate.
      const current = await registry.get(localAccountId)
      context.assertCurrent()
      if (!sameBinding(current, observed)) return false
      await (deps.complete ?? completeSignOut)({ localAccountId, registry, ...context })
      return true
    },
    { localAccountId }
  )
  return finished ? "binding-deactivated" : "skipped"
}

async function defaultProjectionMissing(identity: SignedInIdentity): Promise<boolean> {
  const db = getDb()
  const { binding, user } = identity
  const [userRow, externalRow] = await Promise.all([
    db.users.get(user.id),
    db.externalIdentities.get(
      externalIdentityId("logto", binding.logtoSubject, binding.logtoIssuer)
    ),
  ])
  return !userRow || !externalRow
}

async function repairProjection(
  localAccountId: string,
  state: Extract<CloudSessionState, { status: "active" }>,
  deps: IdentityReconcileDeps
): Promise<IdentityReconcileOutcome> {
  // The cache lives in the open profile's database. A profile that is not the
  // open one is repaired when it is opened, not written from here.
  if (getActiveAccountId() !== localAccountId) return "skipped"
  let assertCurrent: () => void
  try {
    assertCurrent = (deps.captureScope ?? captureAccountScope)(localAccountId)
  } catch {
    return "skipped"
  }
  const registry = deps.registry ?? new UserBindingRegistry()
  const binding = await registry.get(localAccountId)
  const claims = readLogtoIdentity(state.session)
  if (!binding || !claims) return "skipped"
  const identity = signedInIdentityFor(
    await resolveIdentityFromClaims(claims, state.session.issuer, binding.updatedAt),
    binding
  )
  // A refreshed session may carry no ID token, so no profile claims. The
  // binding kept the name and address the sign-in itself saw.
  if (binding.displayName) identity.user = { ...identity.user, displayName: binding.displayName }
  if (binding.email && !identity.user.email)
    identity.user = { ...identity.user, email: binding.email }
  if (!(await (deps.projectionMissing ?? defaultProjectionMissing)(identity))) {
    return "nothing-to-do"
  }
  // Only for the same person, still bound the way the state was read.
  if (!sameBinding(await registry.get(localAccountId), binding)) return "skipped"
  assertCurrent()
  await (deps.writeProjection ?? writeIdentityProjection)(identity, assertCurrent)
  notifyAccountScopeChanged()
  return "profile-repaired"
}

/** Bring the credential store and the binding registry of one profile back in step. */
export async function reconcileCloudIdentity(
  localAccountId: string,
  deps: IdentityReconcileDeps = {}
): Promise<IdentityReconcileOutcome> {
  let state: CloudSessionState
  try {
    state = await (
      deps.readState ??
      ((id: string) =>
        readCloudSessionState({
          localAccountId: id,
          ...(deps.registry ? { registry: deps.registry } : {}),
        }))
    )(localAccountId)
  } catch {
    // An unreadable keyring or registry is not evidence of anything.
    return "skipped"
  }
  try {
    if (state.status === "signed-out") return await finishInterruptedSignOut(localAccountId, deps)
    if (state.status === "active") return await repairProjection(localAccountId, state, deps)
  } catch (error) {
    console.warn("[identity] could not reconcile the profile's cloud identity", error)
    return "skipped"
  }
  // Offline, lapsed or erroring sessions keep their binding on purpose: the
  // same person resumes them.
  return "nothing-to-do"
}

const inFlight = new Map<string, Promise<IdentityReconcileOutcome>>()

/** {@link reconcileCloudIdentity}, sharing one run among concurrent callers per profile. */
export function reconcileCloudIdentityOnce(
  localAccountId: string,
  deps: IdentityReconcileDeps = {}
): Promise<IdentityReconcileOutcome> {
  const running = inFlight.get(localAccountId)
  if (running) return running
  const run = reconcileCloudIdentity(localAccountId, deps).finally(() => {
    if (inFlight.get(localAccountId) === run) inFlight.delete(localAccountId)
  })
  inFlight.set(localAccountId, run)
  return run
}
