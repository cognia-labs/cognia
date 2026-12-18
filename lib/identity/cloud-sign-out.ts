/**
 * Signing a profile out of its cloud account, as one operation with one
 * reported outcome (`auth-operation.ts`).
 *
 * The order is fixed by `signOutFromLogto`: under the auth lock the
 * credentials are cleared first, then the binding is deactivated and the host
 * and self-bound bots are unlinked (`completeSignOut`); outside the lock the
 * captured tokens are revoked at the issuer. What this adds is the account of
 * it. Each step is reported on its own, the state is read back afterwards, and
 * nothing that failed after the clear restores the old credentials:
 *
 * - the clear itself fails → nothing changed, the error propagates;
 * - the binding cannot be deactivated → `partial`, and the same deactivation
 *   is finished on the next start or foreground (`identity-reconcile.ts`);
 * - the issuer does not confirm revocation → `partial`, "not confirmed", never
 *   retried with whatever tokens a newer sign-in holds;
 * - a newer sign-in or a profile switch overtakes it → `superseded`, which a
 *   screen drops instead of reporting.
 *
 * Every settings surface and the sign-in gate call this one function; they
 * used to carry three copies of the composition.
 */

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import {
  signOutFromLogto,
  type LogtoAppSessionDeps,
  type LogtoSignOutOptions,
  type LogtoSignOutReport,
} from "@/lib/logto/app-session"
import type { LogtoRevocationOutcome } from "@/lib/logto/client"

import {
  isSupersededAuthError,
  resultOfSteps,
  type AuthOperationOutcome,
  type AuthOperationStepStatus,
} from "./auth-operation"
import { completeSignOut, type CompleteSignInDeps, type SignOutCleanup } from "./complete-sign-in"
import { readCloudSessionState, type CloudSessionState } from "./cloud-session"

export interface CloudSignOutOutcome extends AuthOperationOutcome {
  /**
   * The issuer's RP-initiated logout URL. The caller opens it (only a screen
   * can) and reports the browser-session step from whether it opened.
   */
  endSessionUrl: string | null
}

export interface CloudSignOutDeps {
  signOut?: (
    deps: LogtoAppSessionDeps,
    options?: LogtoSignOutOptions
  ) => Promise<LogtoSignOutReport>
  complete?: (deps: CompleteSignInDeps) => Promise<SignOutCleanup>
  readState?: (localAccountId: string) => Promise<CloudSessionState>
  options?: LogtoSignOutOptions
}

function revocationStatus(report: LogtoSignOutReport, revoked: boolean): AuthOperationStepStatus {
  if (!report.hadSession || !revoked) return "not-applicable"
  const outcomes = [report.refreshTokenRevocation, report.accessTokenRevocation].filter(
    (outcome): outcome is LogtoRevocationOutcome => outcome !== null
  )
  if (outcomes.some((outcome) => outcome.status === "failed")) return "failed"
  if (outcomes.length > 0 && outcomes.every((outcome) => outcome.status === "unsupported"))
    return "unsupported"
  return "done"
}

async function readBack(
  localAccountId: string,
  deps: CloudSignOutDeps
): Promise<AuthOperationOutcome["state"]> {
  try {
    const state = await (
      deps.readState ?? ((id: string) => readCloudSessionState({ localAccountId: id }))
    )(localAccountId)
    return state.status
  } catch {
    return "unreadable"
  }
}

/** Sign `localAccountId` out of its cloud account and report every step. */
export async function signOutOfCloud(
  localAccountId: string = getActiveAccountId(),
  deps: CloudSignOutDeps = {}
): Promise<CloudSignOutOutcome> {
  let report: LogtoSignOutReport
  try {
    const signOut = deps.signOut ?? signOutFromLogto
    const sessionDeps: LogtoAppSessionDeps = {
      localAccountId,
      afterClear: (context) => (deps.complete ?? completeSignOut)({ localAccountId, ...context }),
    }
    report = await (deps.options ? signOut(sessionDeps, deps.options) : signOut(sessionDeps))
  } catch (error) {
    if (!isSupersededAuthError(error)) throw error
    return {
      localAccountId,
      result: "superseded",
      steps: {},
      state: await readBack(localAccountId, deps),
      endSessionUrl: null,
    }
  }

  const steps: AuthOperationOutcome["steps"] = {}
  if (report.cleanup.status === "done") {
    const cleanup = report.cleanup.detail as SignOutCleanup | undefined
    steps.binding = "done"
    steps.botLinks = cleanup?.botLinks ?? "done"
    steps.hostLink = cleanup?.hostLink ?? "done"
  } else if (report.cleanup.status === "failed") {
    console.warn(
      "[identity] sign-out cleared the credentials but not the binding",
      report.cleanup.error
    )
    // Deactivating the binding refused, so the host and bot steps behind it
    // never ran. All three are finished together on the next reconcile.
    steps.binding = "pending"
    steps.botLinks = "pending"
    steps.hostLink = "pending"
  }
  steps.remoteRevocation = revocationStatus(report, deps.options?.revoke ?? true)
  steps.browserSession = report.endSessionUrl ? "pending" : "not-applicable"

  const unresolved = { ...steps }
  // The browser session is the caller's to finish; it does not make the
  // sign-out itself partial until the caller says it could not open it.
  delete unresolved.browserSession
  return {
    localAccountId,
    result: resultOfSteps(unresolved),
    steps,
    state: await readBack(localAccountId, deps),
    endSessionUrl: report.endSessionUrl,
  }
}

/** Record whether the caller could open the issuer's logout page. */
export function withBrowserSessionResult(
  outcome: CloudSignOutOutcome,
  opened: boolean
): CloudSignOutOutcome {
  if (!outcome.endSessionUrl) return outcome
  const steps = { ...outcome.steps, browserSession: opened ? "done" : "failed" } as const
  return {
    ...outcome,
    steps,
    result: outcome.result === "superseded" ? outcome.result : resultOfSteps(steps),
  }
}
