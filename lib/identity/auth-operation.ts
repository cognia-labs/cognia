/**
 * The result of one sign-in or sign-out, as a screen may hold it.
 *
 * `CloudSessionState` says where a profile stands. It cannot say what one
 * operation did: a sign-out can clear the credentials and still fail to
 * deactivate the binding, unlink the host, or reach the issuer, and a sign-in
 * can bind the person while their profile details fail to cache. Reporting
 * either as plain success or plain failure left the screen and a re-read
 * disagreeing. So an operation reports its scope, one final result and every
 * step it could not finish, and the screen re-reads the state on every branch.
 *
 * Only this summary reaches components: it carries no token, no session and no
 * raw error text, so it is safe to keep in page state.
 */

import { AccountScopeChangedError } from "@/lib/accounts/active-account-id"
import { LogtoAuthOperationSupersededError } from "@/lib/logto/app-session"
import { LogtoSessionLockError } from "@/lib/logto/session-lock"

import type { CloudSessionState } from "./cloud-session"

/**
 * - `completed`: every step finished or did not apply.
 * - `partial`: the decisive step (credentials, binding) took effect and some
 *   step did not; `steps` names which.
 * - `failed`: nothing took effect.
 * - `cancelled`: the person stopped it before anything took effect.
 * - `superseded`: a newer sign-in or sign-out, or a profile switch, overtook
 *   it. Its result belongs to a scope that is gone and must not reach the UI.
 */
export type AuthOperationResult = "completed" | "partial" | "failed" | "cancelled" | "superseded"

/** The side effects of a sign-in or sign-out that can finish independently. */
export type AuthOperationStep =
  /** The cached copy of the person's name and identities in the profile. */
  | "profile"
  /** The profile's binding to the person (deactivated on sign-out). */
  | "binding"
  /** The desktop host's record of who is signed in. */
  | "hostLink"
  /** IM principals admitted because the profile was bound to the person. */
  | "botLinks"
  /** Revoking the tokens at the issuer. */
  | "remoteRevocation"
  /** Ending the issuer's browser session. */
  | "browserSession"

/**
 * - `done`: finished.
 * - `pending`: not finished; it is retried on the next start or foreground.
 * - `unsupported`: the issuer or this platform cannot do it.
 * - `failed`: tried and refused, or the answer never came (unconfirmed).
 * - `not-applicable`: nothing to do here.
 */
export type AuthOperationStepStatus =
  "done" | "pending" | "unsupported" | "failed" | "not-applicable"

export interface AuthOperationOutcome {
  localAccountId: string
  result: AuthOperationResult
  steps: Partial<Record<AuthOperationStep, AuthOperationStepStatus>>
  /** The profile's cloud state read back after the operation. */
  state: CloudSessionState["status"] | "unreadable"
}

/**
 * True when an error means "this operation's scope is gone", not "a step
 * failed": the profile switched or locked, the cross-tab auth lock was lost, or
 * a newer sign-in or sign-out superseded the operation.
 */
export function isSupersededAuthError(error: unknown): boolean {
  return (
    error instanceof AccountScopeChangedError ||
    // `DatabaseScopeChangedError` (lib/db/schema), matched by its code so this
    // module does not load the whole schema to classify an error.
    (error instanceof Error && (error as { code?: unknown }).code === "database_scope_changed") ||
    error instanceof LogtoSessionLockError ||
    error instanceof LogtoAuthOperationSupersededError
  )
}

/** Steps that leave the operation short of complete. */
export function unfinishedSteps(steps: AuthOperationOutcome["steps"]): AuthOperationStep[] {
  return (Object.entries(steps) as [AuthOperationStep, AuthOperationStepStatus][])
    .filter(([, status]) => status === "pending" || status === "failed")
    .map(([step]) => step)
}

/** `completed` unless a step is still pending or failed. */
export function resultOfSteps(
  steps: AuthOperationOutcome["steps"]
): Extract<AuthOperationResult, "completed" | "partial"> {
  return unfinishedSteps(steps).length > 0 ? "partial" : "completed"
}

/**
 * A sign-in failed AFTER its credentials were committed. The state was read
 * back outside the auth lock and is carried here, so the screen follows what
 * the profile actually is instead of the thrown error: `active` means the
 * person is signed in and only a later step failed; anything else (usually a
 * binding that did not land, read as `reauth-required`) means sign in again.
 * Never carries a session or token.
 */
export class SignInIncompleteError extends Error {
  readonly code = "sign-in-incomplete"
  constructor(
    readonly state: AuthOperationOutcome["state"],
    options?: { cause?: unknown }
  ) {
    super(`The sign-in did not finish; the profile now reads ${state}.`, options)
    this.name = "SignInIncompleteError"
  }
}

/**
 * Run a sign-in whose `afterCommit` marks the commit through `committed()`,
 * and turn a failure after the commit into {@link SignInIncompleteError}.
 * Failures before the commit (the credentials never changed) and superseded
 * operations propagate unchanged.
 */
export async function withSignInRecheck<T>(
  run: (committed: () => void) => Promise<T>,
  readBack: () => Promise<CloudSessionState>
): Promise<T> {
  let committed = false
  try {
    return await run(() => {
      committed = true
    })
  } catch (error) {
    if (!committed || isSupersededAuthError(error)) throw error
    let state: AuthOperationOutcome["state"]
    try {
      state = (await readBack()).status
    } catch {
      state = "unreadable"
    }
    throw new SignInIncompleteError(state, { cause: error })
  }
}
