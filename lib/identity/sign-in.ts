/**
 * Turning a Logto session into a person this machine knows — ADR-0149.
 *
 * # Where the `usr_…` comes from
 *
 * ADR-0149 §3 is emphatic that `User.id` is ours and the subject is theirs:
 * nothing joins on a Logto `sub`, so swapping the IdP later is a re-link in one
 * table rather than a migration through every table.
 *
 * That leaves the question of what the id IS on the very first sign-in, before
 * Batch 3's collaboration server exists to assign one. Minting a random id would
 * make two machines invent two different people for the same human, and Batch 3
 * would inherit the mess. So the FIRST value is derived — `usr_` plus a slice of
 * SHA-256 over issuer and subject — which makes every machine agree without a
 * server to ask.
 *
 * The derivation is a minting strategy, not a rule. Once written, the id is an
 * opaque key like any other: nothing re-derives it, nothing compares a stored id
 * against a fresh derivation, and re-linking the same person to a different IdP
 * keeps the id they already have. The property ADR-0149 wanted survives — the id
 * merely happened to be derived once.
 *
 * Since the collaboration server became the authority for `User.id`, the
 * derived value is PROVISIONAL: the first successful contact with the server
 * replaces it with the canonical id through
 * `lib/identity/reconcile-user-id.ts`, keeping the derived one as a legacy
 * alias on the binding. A profile that never reaches a server keeps the
 * derived id for good, which is still the right offline answer.
 *
 * # What signing in does NOT do
 *
 * It does not unlock, gate or touch the profile's data. A LocalProfile is an
 * encryption boundary that opens with its own password; the person is a fact
 * laid on top. Signing out deactivates the binding but keeps its data owner.
 */

import { sha256Hex } from "@/lib/share/hash"
import {
  ORG_ID_PREFIX,
  USER_ID_PREFIX,
  isUserId,
  type Org,
  type OrgRole,
  type User,
} from "@/types/identity"

import type { LogtoSession } from "@/lib/logto/client"
import { isSupersededAuthError } from "./auth-operation"
import { isOfficialIssuer } from "./official-deployment"
import { readLogtoIdentity, type LogtoIdentity } from "./logto-claims"
import {
  UserBindingError,
  UserBindingRegistry,
  isSameBoundUser,
  type BindUserInput,
} from "./user-binding"
import { unlinkSelfBoundPrincipals } from "./principal-links"

import type { UserBindingRow } from "@/lib/accounts/account-db"

/** How many hex characters of the digest an id carries. 24 ≈ 96 bits. */
const DERIVED_ID_LENGTH = 24

async function deriveId(prefix: string, ...parts: string[]): Promise<string> {
  const digest = await sha256Hex(parts.join("\n"))
  return `${prefix}${digest.slice(0, DERIVED_ID_LENGTH)}`
}

/**
 * The id a person gets the first time they sign in on any machine. Stable
 * across machines for one `(issuer, subject)` pair, which is the entire point.
 */
export async function deriveUserId(issuer: string, subject: string): Promise<string> {
  return deriveId(USER_ID_PREFIX, "user", issuer, subject)
}

/**
 * The person's id for a verified `(issuer, subject)`. The official account
 * already mints `usr_` ids as its subject, so a subject from the official
 * issuer that is a valid user id IS the id there; every other issuer's is
 * derived, so no deployment can mint a subject that equals somebody's
 * official id. The desktop host applies the same rule
 * (`official_identity::expected_user_id`), pinned by
 * `crates/cognia-companion-security/fixtures/identity-id-vectors.json`.
 */
export async function expectedUserId(
  issuer: string,
  subject: string,
  official: boolean = isOfficialIssuer(issuer)
): Promise<string> {
  if (official && isUserId(subject)) return subject
  return deriveUserId(issuer, subject)
}

/** The same, for the Org mirroring a Logto organization. */
export async function deriveOrgId(issuer: string, logtoOrganizationId: string): Promise<string> {
  return deriveId(ORG_ID_PREFIX, "org", issuer, logtoOrganizationId)
}

export interface SignedInIdentity {
  user: User
  org?: Org
  /** Absent when the token carried no organization to take a role in. */
  orgRole?: OrgRole
  binding: UserBindingRow
  /**
   * The person is bound but their cached profile (the projection rows) could
   * not be written. The sign-in stands; the cache is repaired later for the
   * same person (`identity-reconcile.ts`).
   */
  projectionPending?: true
}

/**
 * A place to mirror the resolved identity into a queryable projection.
 *
 * Left injectable and optional because the projection tables land in a later
 * slice, and because ADR-0149 §6 makes the collaboration server authoritative
 * for them — the client's copy is a cache, so the writer belongs behind a seam
 * rather than inlined here.
 */
export interface IdentityProjectionWriter {
  upsert(identity: SignedInIdentity, assertCurrent?: () => void): Promise<void>
}

export interface BindSignedInIdentityDeps {
  assertCurrent?: () => void
  /** Defaults to the profile this runtime is serving. */
  localAccountId: string
  registry?: UserBindingRegistry
  projection?: IdentityProjectionWriter
  /** Take the profile over if it belongs to somebody else. Explicit, never a default. */
  takeOverProfile?: boolean
  now?: () => number
  /** Unlinks the previous person's self-bound Feishu principals on a takeover. */
  unlinkSelfBound?: typeof unlinkSelfBoundPrincipals
}

export class SignInError extends Error {
  constructor(
    readonly code: "unreadable-token",
    message: string
  ) {
    super(message)
    this.name = "SignInError"
  }
}

/** Read-only preflight: a rejected candidate cannot mutate profile or session state. */
export async function assertSignedInIdentityOwner(
  session: LogtoSession,
  deps: Pick<BindSignedInIdentityDeps, "localAccountId" | "registry">
): Promise<void> {
  const identity = readLogtoIdentity(session)
  if (!identity)
    throw new SignInError("unreadable-token", "The sign-in carries no readable subject.")
  const owner = await (deps.registry ?? new UserBindingRegistry()).getOwner(deps.localAccountId)
  if (!owner) return
  const userId = await expectedUserId(session.issuer, identity.access.subject)
  if (
    !isSameBoundUser(owner, {
      localAccountId: deps.localAccountId,
      userId,
      logtoSubject: identity.access.subject,
      logtoIssuer: session.issuer,
    })
  ) {
    throw new UserBindingError(
      "already-bound-to-another-user",
      `Profile ${deps.localAccountId} is already bound to ${owner.userId}.`,
      owner
    )
  }
}

/** Build the `User`/`Org` pair a set of Logto claims describes. */
export async function resolveIdentityFromClaims(
  identity: LogtoIdentity,
  issuer: string,
  now: number
): Promise<{ user: User; org?: Org; orgRole?: OrgRole }> {
  const { access, profile, orgRole } = identity

  const user: User = {
    id: await expectedUserId(issuer, access.subject),
    // Falling back to the subject keeps a roster readable when Logto asserted
    // no profile at all; it is a label, and it is replaced on the next sign-in
    // that carries one.
    displayName: profile.name ?? profile.email ?? access.subject,
    createdAt: now,
    updatedAt: now,
  }
  if (profile.email) user.email = profile.email
  if (profile.picture) user.avatarUrl = profile.picture

  if (!access.organizationId) return { user }

  const org: Org = {
    id: await deriveOrgId(issuer, access.organizationId),
    displayName: access.organizationId,
    logtoOrganizationId: access.organizationId,
    createdAt: now,
    updatedAt: now,
  }
  return { user, org, orgRole }
}

/**
 * Read a Logto session, resolve the person it describes, and bind this profile
 * to them.
 *
 * Throws `SignInError` when the access token carries no readable subject —
 * the only case in which there is no person to bind. A profile that already
 * belongs to somebody else raises `UserBindingError`, unless `takeOverProfile`
 * says the caller meant it.
 */
export async function bindSignedInIdentity(
  session: LogtoSession,
  deps: BindSignedInIdentityDeps
): Promise<SignedInIdentity> {
  const identity = readLogtoIdentity(session)
  if (!identity) {
    throw new SignInError(
      "unreadable-token",
      "The Logto access token carries no subject, so there is no person to bind this profile to."
    )
  }

  const now = (deps.now ?? Date.now)()
  const registry = deps.registry ?? new UserBindingRegistry()
  const { user, org, orgRole } = await resolveIdentityFromClaims(identity, session.issuer, now)
  deps.assertCurrent?.()

  const input: BindUserInput = {
    localAccountId: deps.localAccountId,
    userId: user.id,
    logtoSubject: identity.access.subject,
    logtoIssuer: session.issuer,
    now,
    ...(deps.assertCurrent ? { assertCurrent: deps.assertCurrent } : {}),
  }
  if (org) input.orgId = org.id
  if (user.displayName) input.displayName = user.displayName
  if (user.email) input.email = user.email

  const previous = deps.takeOverProfile ? await registry.get(deps.localAccountId) : null
  deps.assertCurrent?.()
  const binding = deps.takeOverProfile ? await registry.rebind(input) : await registry.bind(input)
  deps.assertCurrent?.()

  // A takeover by somebody else ends the previous person's self-bound access
  // to this profile's bots; their confirmed principals stay as approved.
  if (previous && previous.userId !== binding.userId) {
    try {
      await (deps.unlinkSelfBound ?? unlinkSelfBoundPrincipals)({
        localAccountId: deps.localAccountId,
        userId: previous.userId,
        now,
        ...(deps.assertCurrent ? { assertCurrent: deps.assertCurrent } : {}),
      })
    } catch (error) {
      console.warn("[identity] could not unlink the previous person's Feishu principals", error)
    }
  }

  const resolved = signedInIdentityFor({ user, org, orgRole }, binding)

  deps.assertCurrent?.()
  try {
    if (deps.assertCurrent) await deps.projection?.upsert(resolved, deps.assertCurrent)
    else await deps.projection?.upsert(resolved)
  } catch (error) {
    // A profile switch, a lost auth lock or a newer sign-in means this identity
    // no longer belongs here: that is not a cache fault and must not pass.
    if (isSupersededAuthError(error)) throw error
    deps.assertCurrent?.()
    // The binding is written and the credentials are committed, so a re-read
    // already says "active". Failing the sign-in now would contradict it. The
    // cache is a copy, so the sign-in stands and the copy is repaired later.
    console.warn("[identity] the signed-in person's profile could not be cached", error)
    resolved.projectionPending = true
  }
  deps.assertCurrent?.()
  return resolved
}

/**
 * The identity a binding and the claims of its session describe, with the
 * binding's user id winning: it may be the server's canonical id rather than
 * the derived one (`reconcile-user-id.ts`). Shared by sign-in and by the
 * projection repair, so both write the same rows.
 */
export function signedInIdentityFor(
  claims: { user: User; org?: Org; orgRole?: OrgRole },
  binding: UserBindingRow
): SignedInIdentity {
  const { user, org, orgRole } = claims
  const resolved: SignedInIdentity = {
    user: binding.userId === user.id ? user : { ...user, id: binding.userId },
    binding,
  }
  if (org) resolved.org = org
  if (orgRole) resolved.orgRole = orgRole
  return resolved
}
