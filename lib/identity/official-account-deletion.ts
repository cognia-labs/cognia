/**
 * Deleting an official Cognia account (ADR-0215 §10): the identity part.
 *
 * The identity Worker serves `/api/account/deletion` next to its issuer:
 *
 * - `GET` reads the person's state (`none`, `pending` with the purge date,
 *   `purging`, or `cancelled`) and the configured cooling-off window;
 * - `POST` starts the cooling-off period, after which the Worker purges the
 *   person's sign-ins, sessions and tokens;
 * - `DELETE` cancels a pending request.
 *
 * All three take the person's access token. `POST` also wants proof that the
 * person is at the keyboard: an ID token from a sign-in at most 10 minutes
 * old. {@link confirmAccountDeletion} gets one with a fresh login
 * (`prompt=login&max_age=0`) and refuses to go on when that login names
 * someone other than the person signed in on this profile. The fresh tokens
 * prove the request and are then dropped; the profile keeps its own session.
 *
 * `POST` carries the window the person confirmed (`expectedCoolingOffDays`).
 * Only a Worker whose state declares `confirmsCoolingOffDays: true` compares
 * it and answers `409 period_changed` on a mismatch; an older Worker ignored
 * it and scheduled its own window. So a new request is offered only on a
 * declaring Worker ({@link canRequestDeletion}), and after any request the
 * caller re-reads the state and checks the window that was actually
 * scheduled ({@link checkDeletionWindow}).
 *
 * A write whose answer never arrived (transport failure, timeout, a 5xx, or a
 * 2xx without a readable state) fails with `unknown-outcome`: it may or may
 * not have taken effect, so the caller reads before offering anything and
 * never sends it again on its own.
 *
 * Local data is untouched: deleting the account deletes who the person is to
 * Cognia, not what is on this device.
 */

import {
  loginToLogto,
  revokeLogtoToken,
  type LogtoDrivers,
  type LogtoSession,
} from "@/lib/logto/client"
import { decodeJwtPayload, stringClaim } from "@/lib/security/jwt-payload"

import {
  AccountServiceUnreachable,
  callAccountService,
  positiveWholeDays,
  type AccountServiceAnswer,
} from "./official-account-config"
import {
  officialLogtoConfig,
  type OfficialConfigOptions,
  type OfficialDeployment,
} from "./official-deployment"

export interface OfficialDeletionState {
  status: "none" | "pending" | "purging" | "cancelled"
  /** ISO timestamps, present while `pending` or `purging`. */
  requestedAt?: string
  purgeAfter?: string
  /** Server-configured cooling-off window in whole days, when advertised. */
  coolingOffDays?: number
  /**
   * The Worker declared that it checks `expectedCoolingOffDays` on `POST`.
   * Absent on Workers that ignore it; never inferred from anything else.
   */
  confirmsCoolingOffDays?: true
}

export type AccountDeletionErrorCode =
  /** The access token was refused: sign in again. */
  | "unauthorized"
  /** The confirming sign-in was not fresh enough, or not the same person. */
  | "stale-sign-in"
  /** The fresh sign-in named a different person than this profile's. */
  | "different-person"
  /** The configured window differs from the one the person confirmed. */
  | "period-changed"
  /** No whole-day window is known, so nothing can be confirmed. */
  | "unknown-period"
  /** Cooling-off ended and purge is already running; cannot be changed. */
  | "in-progress"
  /** A read got no answer: offline, or the service did not answer in time. */
  | "offline"
  /** A write got no definite answer: read the state before doing anything. */
  | "unknown-outcome"
  | "failed"

export class AccountDeletionError extends Error {
  constructor(
    readonly code: AccountDeletionErrorCode,
    message: string
  ) {
    super(message)
    this.name = "AccountDeletionError"
  }
}

export interface AccountDeletionDeps {
  fetchImpl?: typeof fetch
  signal?: AbortSignal
  /** Deadline for one request; see `ACCOUNT_SERVICE_TIMEOUT_MS`. */
  timeoutMs?: number
}

type Credentials = Pick<LogtoSession, "issuer" | "accessToken">

/** The deletion endpoint beside an issuer: same origin, `/api/account/deletion`. */
export function accountDeletionUrl(issuer: string): string {
  return new URL("/api/account/deletion", issuer).href
}

function readState(body: unknown): OfficialDeletionState {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AccountDeletionError("failed", "Malformed account deletion response")
  }
  const record = body as Record<string, unknown>
  if (
    record.status !== "none" &&
    record.status !== "pending" &&
    record.status !== "purging" &&
    record.status !== "cancelled"
  ) {
    throw new AccountDeletionError(
      "failed",
      `Unexpected account deletion status: ${String(record.status)}`
    )
  }
  const coolingOffDays = positiveWholeDays(record.coolingOffDays)
  return {
    status: record.status,
    ...(typeof record.requestedAt === "string" ? { requestedAt: record.requestedAt } : {}),
    ...(typeof record.purgeAfter === "string" ? { purgeAfter: record.purgeAfter } : {}),
    ...(coolingOffDays !== undefined ? { coolingOffDays } : {}),
    ...(record.confirmsCoolingOffDays === true ? { confirmsCoolingOffDays: true as const } : {}),
  }
}

async function call(
  method: "GET" | "POST" | "DELETE",
  credentials: Credentials,
  deps: AccountDeletionDeps,
  body?: unknown
): Promise<OfficialDeletionState> {
  const write = method !== "GET"
  let answer: AccountServiceAnswer
  try {
    answer = await callAccountService(
      accountDeletionUrl(credentials.issuer),
      {
        method,
        headers: {
          authorization: `Bearer ${credentials.accessToken}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      deps
    )
  } catch (cause) {
    if (!(cause instanceof AccountServiceUnreachable)) throw cause
    throw new AccountDeletionError(write ? "unknown-outcome" : "offline", cause.message)
  }
  const payload =
    answer.body && typeof answer.body === "object" && !Array.isArray(answer.body)
      ? (answer.body as Record<string, unknown>)
      : null
  if (answer.ok) {
    try {
      return readState(payload)
    } catch (cause) {
      if (!write) throw cause
      throw new AccountDeletionError(
        "unknown-outcome",
        "the account service answered without a readable deletion state"
      )
    }
  }
  const description =
    typeof payload?.error_description === "string"
      ? payload.error_description
      : `HTTP ${answer.status}`
  if (answer.status === 401) throw new AccountDeletionError("unauthorized", description)
  if (answer.status === 403) throw new AccountDeletionError("stale-sign-in", description)
  if (answer.status === 409 && payload?.error === "period_changed")
    throw new AccountDeletionError("period-changed", description)
  if (answer.status === 409) throw new AccountDeletionError("in-progress", description)
  // A server error after a write may come after the change was stored.
  if (write && answer.status >= 500) throw new AccountDeletionError("unknown-outcome", description)
  throw new AccountDeletionError("failed", description)
}

export function readAccountDeletion(
  session: Credentials,
  deps: AccountDeletionDeps = {}
): Promise<OfficialDeletionState> {
  return call("GET", session, deps)
}

export function cancelAccountDeletion(
  session: Credentials,
  deps: AccountDeletionDeps = {}
): Promise<OfficialDeletionState> {
  return call("DELETE", session, deps)
}

/**
 * Whether a new deletion request may be offered for this state: nothing is
 * pending or purging, the Worker declared that it checks the confirmed window,
 * and a whole-day window is known for the person to confirm.
 */
export function canRequestDeletion(
  state: OfficialDeletionState
): state is OfficialDeletionState & { coolingOffDays: number; confirmsCoolingOffDays: true } {
  return (
    (state.status === "none" || state.status === "cancelled") &&
    state.confirmsCoolingOffDays === true &&
    positiveWholeDays(state.coolingOffDays) !== undefined
  )
}

const DAY_MS = 24 * 60 * 60 * 1000
/** Rounding slack for timestamps stored at second precision. */
const WINDOW_TOLERANCE_MS = 1_000
/** ISO 8601 with an explicit UTC designator or offset: never local time. */
const ZONED_ISO_INSTANT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i

function utcInstant(value: string | undefined): number | undefined {
  if (!value || !ZONED_ISO_INSTANT.test(value)) return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

export type DeletionWindowCheck =
  | { kind: "matches"; actualDays: number }
  | { kind: "differs"; actualDays: number }
  /** The state carries no pair of zoned timestamps to measure. */
  | { kind: "unverifiable" }

/**
 * Compare the window a request actually got (`purgeAfter - requestedAt`,
 * measured between UTC instants, so time zones and daylight saving play no
 * part) with the whole days the person confirmed.
 */
export function checkDeletionWindow(
  state: Pick<OfficialDeletionState, "requestedAt" | "purgeAfter">,
  confirmedDays: number
): DeletionWindowCheck {
  const requestedAt = utcInstant(state.requestedAt)
  const purgeAfter = utcInstant(state.purgeAfter)
  if (requestedAt === undefined || purgeAfter === undefined || purgeAfter < requestedAt) {
    return { kind: "unverifiable" }
  }
  const windowMs = purgeAfter - requestedAt
  const actualDays = windowMs / DAY_MS
  return Math.abs(windowMs - confirmedDays * DAY_MS) <= WINDOW_TOLERANCE_MS
    ? { kind: "matches", actualDays }
    : { kind: "differs", actualDays }
}

/**
 * Start the cooling-off period with a session from a sign-in that just
 * happened, stating the whole days the person confirmed.
 */
export function requestAccountDeletion(
  fresh: Pick<LogtoSession, "issuer" | "accessToken" | "idToken">,
  deps: AccountDeletionDeps & { expectedCoolingOffDays: number }
): Promise<OfficialDeletionState> {
  if (positiveWholeDays(deps.expectedCoolingOffDays) === undefined) {
    return Promise.reject(
      new AccountDeletionError("unknown-period", "no confirmed whole-day cooling-off window")
    )
  }
  if (!fresh.idToken) {
    return Promise.reject(
      new AccountDeletionError("stale-sign-in", "the confirming sign-in returned no ID token")
    )
  }
  return call("POST", fresh, deps, {
    id_token: fresh.idToken,
    expectedCoolingOffDays: deps.expectedCoolingOffDays,
  })
}

export interface ConfirmAccountDeletionDeps extends AccountDeletionDeps {
  /** The whole days the person confirmed; sent as `expectedCoolingOffDays`. */
  expectedCoolingOffDays: number
  login?: typeof loginToLogto
  revoke?: typeof revokeLogtoToken
  /**
   * Final fence evaluated right after interactive re-authentication completes
   * and immediately before `POST /api/account/deletion`. Rejects if the local
   * profile switched or signed out while the browser was open.
   */
  assertActive?: (expectedSub: string) => void | Promise<void>
  /** Notifies the caller right before `POST` starts so "Stop" UI can settle. */
  onSubmitting?: () => void
}

/**
 * Sign in again, check it is the same person, and request the deletion with
 * that sign-in's tokens.
 */
export async function confirmAccountDeletion(
  deployment: OfficialDeployment,
  drivers: LogtoDrivers,
  options: Omit<OfficialConfigOptions, "freshLogin">,
  current: Pick<LogtoSession, "accessToken">,
  deps: ConfirmAccountDeletionDeps
): Promise<OfficialDeletionState> {
  const expected = stringClaim(decodeJwtPayload(current.accessToken), "sub")
  if (!expected) {
    throw new AccountDeletionError("unauthorized", "this profile's session names no person")
  }
  if (positiveWholeDays(deps.expectedCoolingOffDays) === undefined) {
    throw new AccountDeletionError("unknown-period", "no confirmed whole-day cooling-off window")
  }
  deps.signal?.throwIfAborted()
  const fresh = await (deps.login ?? loginToLogto)(
    {
      ...officialLogtoConfig(deployment, { ...options, freshLogin: true }),
      ...(deps.signal ? { signal: deps.signal } : {}),
    },
    drivers
  )
  const disposeFreshRefreshToken = () => {
    if (!fresh.refreshToken) return
    void (deps.revoke ?? revokeLogtoToken)(
      { issuer: fresh.issuer, clientId: fresh.clientId },
      fresh.refreshToken,
      "refresh_token",
      deps.fetchImpl ?? drivers.fetchImpl
    ).catch(() => undefined)
  }
  try {
    deps.signal?.throwIfAborted()
    await deps.assertActive?.(expected)
    deps.signal?.throwIfAborted()
    if (stringClaim(decodeJwtPayload(fresh.accessToken), "sub") !== expected) {
      throw new AccountDeletionError(
        "different-person",
        "the confirming sign-in is a different account than the one signed in here"
      )
    }
    deps.onSubmitting?.()
    // Once POST begins, do not pass the interactive-wait signal: cancelling the
    // HTTP read after the Worker accepted the request would falsely report the
    // scheduled deletion as cancelled. The request's own deadline still bounds
    // it, and an unanswered POST surfaces as `unknown-outcome`.
    return await requestAccountDeletion(fresh, {
      fetchImpl: deps.fetchImpl,
      timeoutMs: deps.timeoutMs,
      expectedCoolingOffDays: deps.expectedCoolingOffDays,
    })
  } finally {
    disposeFreshRefreshToken()
  }
}
