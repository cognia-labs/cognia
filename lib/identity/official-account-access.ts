/**
 * Issuer login sessions and WebAuthn recovery (`/api/account/access`). Sync
 * devices and paired Hosts have separate owners.
 *
 * Failures are named so the screen can tell them apart:
 *
 * - `unsupported`: the read got a 404, so this issuer predates login
 *   management;
 * - `expired`: 401/403, sign in again;
 * - `offline`: a read got no answer (transport failure or timeout);
 * - `stale`: a write named a login that is already gone (404);
 * - `lastMethod`: removing that passkey would leave no way to sign in, or it
 *   is already gone (the Worker answers 409 for both; re-read to tell);
 * - `unconfirmed`: a write got no definite answer (transport failure,
 *   timeout, a 5xx, or a 2xx without a readable snapshot), so it may or may
 *   not have taken effect. Re-read; never send it again on your own.
 */
import { z } from "zod"

import type { LogtoSession } from "@/lib/logto/client"
import type { PlatformSignInDrivers } from "@/lib/logto/platform-drivers"
import { createPlatformFetch } from "@/lib/network/platform-fetch"
import { decodeJwtPayload, stringClaim } from "@/lib/security/jwt-payload"

import {
  AccountServiceUnreachable,
  callAccountService,
  type AccountServiceAnswer,
} from "./official-account-config"
import type { OfficialDeployment } from "./official-deployment"
import {
  withFreshOfficialAuth,
  type MutateOfficialIdentityDeps,
  type OfficialIdentitiesDeps,
} from "./official-linked-identities"

const date = z.string().refine((value) => Number.isFinite(Date.parse(value)))
const snapshot = z.object({
  sessions: z.array(
    z.object({
      id: z.string(),
      current: z.boolean(),
      userAgent: z.string().nullable(),
      createdAt: date,
      lastActiveAt: date,
      expiresAt: date,
    })
  ),
  passkeys: z.array(z.object({ id: z.string(), name: z.string().nullable(), createdAt: date })),
  activity: z.array(
    z.object({
      id: z.number(),
      at: date,
      kind: z.enum([
        "signedIn",
        "sessionEnded",
        "othersEnded",
        "passkeyAdded",
        "passkeyRemoved",
        "passkeyUsed",
      ]),
    })
  ),
})
export type AccountAccessSnapshot = z.infer<typeof snapshot>
export type SessionTarget = { sessionId: string } | { others: true }
export type PasskeyAction = { enroll: true } | { passkeyId: string }
type Session = Pick<LogtoSession, "issuer" | "accessToken">

export type AccountAccessErrorCode =
  "unsupported" | "stale" | "expired" | "lastMethod" | "offline" | "unconfirmed" | "failed"

export class AccountAccessError extends Error {
  constructor(
    readonly code: AccountAccessErrorCode,
    options?: { cause?: unknown }
  ) {
    super(code, options)
    this.name = "AccountAccessError"
  }
}

export interface AccountAccessDeps extends OfficialIdentitiesDeps {
  /** Deadline for one request; see `ACCOUNT_SERVICE_TIMEOUT_MS`. */
  timeoutMs?: number
}

export function accountAccessUrl(issuer: string): string {
  return new URL("/api/account/access", issuer).href
}

async function send(
  session: Session,
  body: SessionTarget | { passkeyId: string; id_token: string } | null,
  deps: AccountAccessDeps
): Promise<AccountAccessSnapshot> {
  const write = body !== null
  let answer: AccountServiceAnswer
  try {
    answer = await callAccountService(
      accountAccessUrl(session.issuer),
      {
        method: write ? "DELETE" : "GET",
        headers: {
          authorization: `Bearer ${session.accessToken}`,
          accept: "application/json",
          ...(write ? { "content-type": "application/json" } : {}),
        },
        ...(write ? { body: JSON.stringify(body) } : {}),
      },
      deps
    )
  } catch (cause) {
    if (!(cause instanceof AccountServiceUnreachable)) throw cause
    throw new AccountAccessError(write ? "unconfirmed" : "offline", { cause })
  }
  if (answer.status === 404) throw new AccountAccessError(write ? "stale" : "unsupported")
  if (answer.status === 401 || answer.status === 403) throw new AccountAccessError("expired")
  if (answer.status === 409 && body && "passkeyId" in body)
    throw new AccountAccessError("lastMethod")
  // A server error after a write may come after the change was stored.
  if (write && answer.status >= 500) throw new AccountAccessError("unconfirmed")
  if (!answer.ok) throw new AccountAccessError("failed")
  const parsed = snapshot.safeParse(answer.body)
  if (!parsed.success) {
    throw new AccountAccessError(write ? "unconfirmed" : "failed", { cause: parsed.error })
  }
  return parsed.data
}

export function readAccountAccess(session: Session, deps: AccountAccessDeps = {}) {
  return send(session, null, deps)
}

/**
 * End one other login (`{ sessionId }`) or every other login (`{ others: true }`).
 * Sends exactly that target, once; a target naming a login never widens to
 * all others. The answer is the Worker's snapshot after the change; callers
 * still re-read before showing what is left.
 */
export function endAccountSessions(
  session: Session,
  target: SessionTarget,
  deps: AccountAccessDeps = {}
) {
  const body: SessionTarget =
    "sessionId" in target ? { sessionId: target.sessionId } : { others: true }
  return send(session, body, deps)
}

export function changeRecoveryPasskey(
  deployment: OfficialDeployment,
  current: Session,
  { drivers, redirectUri, clientKind }: PlatformSignInDrivers,
  action: PasskeyAction,
  deps: MutateOfficialIdentityDeps & Pick<AccountAccessDeps, "timeoutMs"> = {}
) {
  const sub = stringClaim(decodeJwtPayload(current.accessToken), "sub")
  if (!sub) throw new AccountAccessError("expired")
  return withFreshOfficialAuth(
    deployment,
    drivers,
    {
      redirectUri,
      clientKind,
      ...("enroll" in action ? { enrollPasskeyFor: sub } : {}),
    },
    current,
    deps,
    async (fresh) => {
      // WebAuthn runs only on the issuer origin before the PKCE callback. Read with
      // the original login so the "current" badge stays on the right device.
      if ("enroll" in action) return readAccountAccess(current, deps)
      return send(current, { passkeyId: action.passkeyId, id_token: fresh.idToken! }, deps)
    }
  )
}

const noticeSchema = z.object({
  notice: z
    .object({
      id: z.number(),
      at: date,
      kind: z.enum(["passkeyAdded", "passkeyRemoved", "passkeyUsed"]),
    })
    .nullable(),
})

/** Read just one recovery event when an existing login returns to the foreground. */
export async function latestRecoveryNotice(session: Session, deps: OfficialIdentitiesDeps = {}) {
  const fetchImpl = deps.fetchImpl ?? (createPlatformFetch() as unknown as typeof fetch)
  const response = await fetchImpl(
    new URL("/api/account/access?notice=latest", session.issuer).href,
    {
      headers: { authorization: `Bearer ${session.accessToken}`, accept: "application/json" },
      signal: deps.signal,
    }
  )
  if (!response.ok) return null
  return noticeSchema.parse(await response.json()).notice
}
