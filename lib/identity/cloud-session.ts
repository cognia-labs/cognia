/**
 * Discriminated union representing the cloud sign-in state of a `LocalProfile`.
 *
 * Models each authentication state explicitly (rather than a nullable session)
 * so expired tokens, missing local profile bindings, and offline conditions are
 * never mistaken for an active login:
 *
 * - `signed-out`: no user is signed into this local profile.
 * - `active`: valid token AND verified local profile binding (the only state
 *   permitted to act as this cloud user).
 * - `reauth-required`: sign-in must be renewed — either issuer-side (`expired`,
 *   `revoked`) or local (`binding-missing` / `binding-mismatch`, e.g. after a
 *   crash between token write and profile binding).
 * - `offline`: identity issuer could not be reached; tokens are retained for
 *   later refresh and local data remains usable, while cloud operations pause.
 * - `error`: issuer returned an unexpected error payload, preserved for display.
 *
 * Note: `AccountIdentitySummary` is extracted from unverified token claims for
 * UI display only; authorization is always re-verified server-side.
 */

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import {
  resolveLogtoSession,
  type LogtoAppSessionDeps,
  type LogtoSessionResolution,
} from "@/lib/logto/app-session"
import {
  toLogtoSessionMetadata,
  type LogtoSession,
  type LogtoSessionMetadata,
} from "@/lib/logto/client"

import { readLogtoIdentity } from "./logto-claims"
import { UserBindingRegistry } from "./user-binding"

import type { UserBindingRow } from "@/lib/accounts/account-db"
import type { OrgRole } from "@/types/identity"

/** Who this profile is signed in as, for display. Not an authorization input. */
export interface AccountIdentitySummary {
  /** The canonical `usr_…` the profile is bound to. */
  userId: string
  /** The Logto subject the token names. An identifier, never a key. */
  logtoSubject: string
  displayName?: string
  email?: string
  /** The `org_…` the binding names, when the session is organization-scoped. */
  orgId?: string
  /** The Logto organization the token is scoped to, when it is. */
  logtoOrganizationId?: string
  /** The role the token's `organization_roles` map to. A hint until the server says. */
  orgRole?: OrgRole
}

/** Reason a cloud session requires interactive re-authentication. */
export type CloudSessionReauthReason =
  "expired" | "revoked" | "binding-missing" | "binding-mismatch"

/** Discriminated authentication state consumed by account, pairing, and collaboration UIs. */
export type CloudSessionState =
  | { status: "signed-out" }
  | { status: "active"; session: LogtoSession; identity: AccountIdentitySummary }
  | {
      status: "reauth-required"
      reason: CloudSessionReauthReason
      /** What is known about the lapsed login, so the prompt can name it. */
      sessionMetadata: LogtoSessionMetadata | null
    }
  | { status: "offline"; sessionMetadata: LogtoSessionMetadata }
  | { status: "error"; reason: string; sessionMetadata: LogtoSessionMetadata | null }

export interface ReadCloudSessionStateDeps {
  /** Defaults to the profile this runtime is serving. */
  localAccountId?: string
  registry?: Pick<UserBindingRegistry, "get">
  /** The token-level resolution. Injectable so a test needs no keyring. */
  resolve?: (deps: LogtoAppSessionDeps) => Promise<LogtoSessionResolution>
  session?: Omit<LogtoAppSessionDeps, "localAccountId">
}

/** Build the display summary from what the token and the binding say. */
export function summarizeIdentity(
  session: LogtoSession,
  binding: UserBindingRow
): AccountIdentitySummary {
  const identity = readLogtoIdentity(session)
  const summary: AccountIdentitySummary = {
    userId: binding.userId,
    logtoSubject: binding.logtoSubject,
  }
  const displayName = binding.displayName ?? identity?.profile.name
  const email = binding.email ?? identity?.profile.email
  if (displayName) summary.displayName = displayName
  if (email) summary.email = email
  if (binding.orgId) summary.orgId = binding.orgId
  if (identity?.access.organizationId) {
    summary.logtoOrganizationId = identity.access.organizationId
    summary.orgRole = identity.orgRole
  }
  return summary
}

/**
 * Where this profile stands with the cloud, right now.
 *
 * Never throws on the issuer's account. A registry that cannot be read is a
 * local fault and does propagate, because "signed out" would be a lie about
 * a profile that may well be bound.
 */
export async function readCloudSessionState(
  deps: ReadCloudSessionStateDeps = {}
): Promise<CloudSessionState> {
  const localAccountId = deps.localAccountId ?? getActiveAccountId()
  const resolve = deps.resolve ?? resolveLogtoSession
  const resolved = await resolve({ ...deps.session, localAccountId })

  switch (resolved.status) {
    case "none":
      return { status: "signed-out" }
    case "reauth-required":
      return {
        status: "reauth-required",
        reason: resolved.reason,
        sessionMetadata: resolved.metadata,
      }
    case "offline":
      return { status: "offline", sessionMetadata: resolved.metadata }
    case "error":
      return { status: "error", reason: resolved.reason, sessionMetadata: resolved.metadata }
    case "active": {
      const registry = deps.registry ?? new UserBindingRegistry()
      const binding = await registry.get(localAccountId)
      const identity = readLogtoIdentity(resolved.session)
      if (
        !binding ||
        binding.signedOutAt !== undefined ||
        !identity ||
        binding.logtoSubject !== identity.access.subject ||
        binding.logtoIssuer.replace(/\/+$/, "") !== resolved.session.issuer.replace(/\/+$/, "")
      ) {
        return {
          status: "reauth-required",
          reason:
            !binding || binding.signedOutAt !== undefined ? "binding-missing" : "binding-mismatch",
          sessionMetadata: toLogtoSessionMetadata(resolved.session),
        }
      }
      return {
        status: "active",
        session: resolved.session,
        identity: summarizeIdentity(resolved.session, binding),
      }
    }
  }
}

/** True for the states in which anything cloud-side may run as this person. */
export function isCloudSessionActive(
  state: CloudSessionState
): state is Extract<CloudSessionState, { status: "active" }> {
  return state.status === "active"
}

/**
 * True when the person should be asked to sign in again. `offline` is not
 * that: asking somebody to re-authenticate because the network dropped would
 * throw away a refresh token that still works.
 */
export function cloudSessionNeedsReauth(
  state: CloudSessionState
): state is Extract<CloudSessionState, { status: "reauth-required" }> {
  return state.status === "reauth-required"
}

function normalizeIssuer(issuer: string): string {
  return issuer.trim().replace(/\/+$/, "")
}

/**
 * Whether `state` belongs to `deployment`'s announced OIDC authority.
 *
 * Changing a profile's self-hosted gateway leaves the previous deployment's
 * (or official account's) session in the keyring until the person signs out or
 * signs in to the new host. Treating that foreign session as valid for the new
 * deployment would both bypass the sign-in gate and present the old bearer
 * token to the new collaboration service.
 */
export function sessionMatchesDeployment(
  state: CloudSessionState,
  deployment: { config?: { oidc?: { issuer?: string; audience?: string } | null } | null }
): boolean {
  const expectedIssuer = deployment.config?.oidc?.issuer
  if (!expectedIssuer) return state.status !== "signed-out"
  const normalizedExpected = normalizeIssuer(expectedIssuer)
  const expectedAudience = deployment.config?.oidc?.audience

  switch (state.status) {
    case "signed-out":
      return false
    case "active": {
      if (!state.session?.issuer) return false
      if (normalizeIssuer(state.session.issuer) !== normalizedExpected) return false
      if (
        expectedAudience &&
        state.session.resource &&
        state.session.resource !== expectedAudience
      ) {
        return false
      }
      return true
    }
    case "offline": {
      const issuer = state.sessionMetadata?.issuer
      return Boolean(issuer && normalizeIssuer(issuer) === normalizedExpected)
    }
    case "reauth-required":
    case "error": {
      if (!state.sessionMetadata) return true
      return Boolean(
        state.sessionMetadata.issuer &&
        normalizeIssuer(state.sessionMetadata.issuer) === normalizedExpected
      )
    }
  }
}
